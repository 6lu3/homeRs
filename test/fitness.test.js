'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fitness = require('../public/fitness');

const sample = { sex: 'M', age: 30, height: 175, weight: 70, activity: 3 };

test('按 fitness-nutrition 的 Mifflin-St Jeor 公式估算，活动系数在取整前应用', () => {
  const { bmr, tdee, bmi, kcal } = fitness.estimate(sample, 'maintain');
  assert.deepEqual([bmr, tdee, bmi, kcal], [1649, 2556, 22.9, 2556]);
  assert.equal(fitness.estimate(sample, 'cut').kcal, 2306);
  assert.equal(fitness.estimate(sample, 'bulk').kcal, 2806);
  const light = fitness.estimate({ sex: 'F', age: 32, height: 160, weight: 60, activity: 2 }, 'maintain');
  assert.deepEqual([light.bmr, light.tdee], [1279, 1759]);
});

test('无效身体参数、未成年人、低体重或热量过低时不给出减脂建议', () => {
  for (const bad of [{ age: 17 }, { height: 0 }, { weight: NaN }, { sex: 'X' }, { activity: 6 }]) {
    assert.throws(() => fitness.estimate({ ...sample, ...bad }, 'maintain'));
  }
  assert.throws(() => fitness.estimate({ ...sample, weight: 50 }, 'cut'), /体重/);
  assert.throws(() => fitness.estimate({ sex: 'F', age: 40, height: 160, weight: 55, activity: 1 }, 'cut'), /热量/);
});

test('营养克数按 4/9/4 换算，按体重限制蛋白质后把剩余热量分给碳水', () => {
  const { protein, fat, carbs } = fitness.targets({ kcal: 2000, goal: 'maintain', protein: 110 });
  assert.deepEqual([protein, fat, carbs], [110, 67, 240]);
  assert.ok(fitness.estimate(sample, 'bulk').protein <= 154);
  assert.ok(fitness.estimate(sample, 'bulk').protein >= 112);
});

const settings = { goal: 'maintain', kcal: 2000, protein: 110, diet: 'mixed', sessions: 3, equipment: 'home' };

const stock = (...names) => names.map(name => ({ name, quantity: 1 }));
const foodIds = meal => meal.foods.map(f => f.id);

test('库存按常用名称和别名匹配，跳过用完、回收和过期的物品，也不把加工品当作原料', () => {
  const items = [
    ...stock(' 西 红 柿 ', '番茄', '鸡胸', '鲜牛奶', '燕麦', '冻虾仁', '土豆淀粉', '苹果醋', '牛肉面', '洗衣粉'),
    { name: '大米', quantity: 0 }, { name: '鸡蛋', quantity: 3, deleted_at: '2026-12-13' },
    { name: '老豆腐', quantity: 1, expires_at: '2026-12-14' },
    { name: '黄瓜', quantity: 2, expires_at: '2026-12-13' },
  ];
  assert.deepEqual(fitness.stockFoods(items, '2026-12-14'), new Set(['tomato', 'chicken', 'milk', 'oats', 'shrimp', 'tofu']));
});

test('复制到家庭菜单只关联日期有效且唯一的库存，同一种食材多个批次不猜测归属', () => {
  const items = [
    { id: 11, name: '西红柿', quantity: 2 }, { id: 12, name: '番茄', quantity: 1, expires_at: '2026-12-15' },
    { id: 13, name: '大米', quantity: 0 }, { id: 14, name: '三文鱼', quantity: 2, deleted_at: '2026-12-14' },
  ];
  assert.equal(fitness.stockLinks(items, '2026-12-15').get('tomato'), null);
  assert.deepEqual(fitness.stockLinks(items, '2026-12-16'), new Map([['tomato', 11]]));
});

test('食材列表可按别名搜到对应食材，蛋奶素过滤肉类水产，分类没有遗漏或重复', () => {
  assert.deepEqual(fitness.foodChoices('mixed', '西红柿'), ['tomato']);
  assert.ok(fitness.foodChoices('mixed', '鱼').includes('salmon'));
  assert.deepEqual(fitness.foodChoices('vegetarian', '鱼'), []);
  assert.ok(fitness.foodChoices('vegetarian').includes('egg'));
  assert.deepEqual(fitness.foodChoices('mixed').sort(), Object.keys(fitness.foods).sort());
});

test('常见家常食材支持按别名搜索、带规格库存匹配，冻豆腐与普通豆腐分开', () => {
  const names = ['黑米', '牛腱子', '冰鲜带鱼500g', '冻豆腐', '豆腐', '藕', '油麦菜', '车厘子', '脱脂奶', '开心果'];
  const ids = ['blackRice', 'beefShank', 'hairtail', 'frozenTofu', 'tofu', 'lotusRoot', 'romaine', 'cherry', 'skimMilk', 'pistachio'];
  assert.deepEqual(fitness.stockFoods(stock(...names), '2026-12-14'), new Set(ids));
  assert.deepEqual(fitness.foodChoices('mixed', '牛腱子'), ['beefShank']);
  assert.deepEqual(fitness.foodChoices('vegetarian', '牛腱子'), []);
  assert.deepEqual(fitness.foodChoices('vegetarian', '车厘子'), ['cherry']);
  assert.deepEqual(fitness.stockFoods(stock('牛腱子面', '带鱼罐头', '藕粉', '开心果酱'), '2026-12-14'), new Set());
});

test('选用新增食材生成一周餐单，换推荐、保存和营养估算都遵守选择范围', () => {
  const likedFoods = ['blackRice', 'beefShank', 'hairtail', 'lotusRoot', 'romaine', 'cherry', 'skimMilk', 'pistachio'];
  const items = stock('黑米', '牛腱', '带鱼', '莲藕', '油麦菜', '樱桃', '脱脂牛奶', '开心果', '虾仁');
  const s = { ...settings, stockMode: 'only', onlyLiked: true, likedFoods, excludedFoods: ['shrimp'] };
  const plan = fitness.cleanPlan(fitness.buildWeek(s, '2026-12-14', items));
  assert.deepEqual(plan.settings, s);
  const seen = new Set();
  for (const meals of [...plan.days.map(d => d.meals), fitness.dayMeals(s, 2, fitness.stockFoods(items, '2026-12-15'))]) {
    for (const id of meals.flatMap(foodIds)) seen.add(id);
    const totals = fitness.nutrients(meals.flatMap(m => m.foods));
    assert.ok(Math.abs(totals.kcal - s.kcal) < 40);
  }
  assert.deepEqual(seen, new Set(likedFoods));
});

test('每种食材能通过品名匹配自身，具备每百克的热量和三项营养素', () => {
  for (const [id, food] of Object.entries(fitness.foods)) {
    assert.deepEqual(fitness.stockFoods(stock(food.name), '2026-12-14'), new Set([id]), food.name);
    const { kcal, protein, fat, carbs } = fitness.nutrients([{ id, grams: 100 }]);
    assert.ok(kcal > 0 && kcal <= 900, food.name);
    assert.ok([protein, fat, carbs].every(n => n >= 0 && n <= 100), food.name);
    assert.ok(protein + fat + carbs <= 101, food.name);
  }
});

test('所有内置食材都可用于限制范围的配餐', () => {
  assert.ok(Object.keys(fitness.foods).length >= 200);
  for (const { key, ids } of fitness.foodGroups) for (const id of ids) {
    const likedFoods = [id];
    if (key !== 'grain') likedFoods.push('rice');
    if (!['meat', 'seafood', 'bean'].includes(key)) likedFoods.push('chicken');
    if (!['leaf', 'veg', 'fungi'].includes(key)) likedFoods.push('tomato');
    const meals = fitness.dayMeals({ ...settings, onlyLiked: true, likedFoods }, 0);
    assert.deepEqual(new Set(meals.flatMap(foodIds)), new Set(likedFoods), id);
    assert.ok(meals.flatMap(m => m.foods).every(f => f.grams >= 1 && f.grams <= 3000), id);
  }
});

test('自定义食材独立匹配库存和偏好，按参考食材的营养与分类生成、保存并换餐', () => {
  const customFoods = [
    { id: 'custom_a', name: '胚芽米', baseId: 'rice' },
    { id: 'custom_b', name: '石斑鱼', baseId: 'fish' },
    { id: 'custom_c', name: '乌塌菜', baseId: 'cabbage' },
    { id: 'custom_d', name: '山茶油', baseId: 'oil' },
  ];
  const likedFoods = customFoods.map(f => f.id);
  const s = { ...settings, customFoods, likedFoods, excludedFoods: ['fish'], onlyLiked: true, stockMode: 'only' };
  const items = stock('胚芽米', '冰鲜石斑鱼500g', '乌塌菜', '山茶油', '鲈鱼').map((it, id) => ({ ...it, id }));
  const start = '2026-12-14';
  const catalog = fitness.catalog(customFoods);
  assert.deepEqual(catalog.foodChoices('mixed', '石斑'), ['custom_b']);
  assert.deepEqual(catalog.foodChoices('vegetarian', '石斑'), []);
  assert.deepEqual(catalog.stockLinks(items, start).get('custom_b'), 1);
  assert.deepEqual(fitness.stockFoods(items, start), new Set(['fish']));
  assert.deepEqual(fitness.foodChoices('mixed', '石斑'), []);
  assert.deepEqual(catalog.nutrients([{ id: 'custom_b', grams: 75 }]), fitness.nutrients([{ id: 'fish', grams: 75 }]));
  const plan = fitness.cleanPlan(fitness.buildWeek(s, start, items));
  assert.deepEqual(plan.settings, s);
  for (const meals of [...plan.days.map(d => d.meals), fitness.dayMeals(s, 2, catalog.stockFoods(items, start))]) {
    assert.deepEqual(new Set(meals.flatMap(foodIds)), new Set(likedFoods));
    assert.match(meals[1].name, /乌塌菜.*石斑鱼.*胚芽米/);
    assert.ok(Math.abs(catalog.nutrients(meals.flatMap(m => m.foods)).kcal - s.kcal) < 40);
  }
  assert.throws(() => fitness.buildWeek({ ...s, diet: 'vegetarian' }, start, items), /蛋白质/);
  assert.throws(() => fitness.cleanPlan({ ...plan, settings }), /已有食材/);
});

test('自定义食材校验编号、名称和内置参考，只保留必要字段', () => {
  const entry = { id: 'custom_1', name: '奶油生菜', baseId: 'lettuce' };
  const plan = fitness.buildWeek(settings, '2026-12-14');
  const save = customFoods => fitness.cleanPlan({ ...plan, settings: { ...settings, customFoods } });
  const saved = save([{ ...entry, name: ' 奶油生菜 ', kcal: 999, items: stock('苹果') }]);
  assert.deepEqual(saved.settings.customFoods, [entry]);
  for (const bad of [
    null, {}, [null], [entry, entry], [entry, { ...entry, id: 'custom_2', name: '奶油 生菜' }],
    ...[{ id: 'constructor' }, { id: 'rice' }, { id: 'custom_<x>' }, { name: ' ' }, { name: '菜'.repeat(50) },
      { name: '西红柿' }, { name: '大米' }, { baseId: '__proto__' }, { baseId: 'custom_1' }, { baseId: ['rice'] }]
      .map(patch => [{ ...entry, ...patch }]),
  ]) assert.throws(() => save(bad), /食材/, JSON.stringify(bad));
});

test('优先搭配现有食材，缺少的类别按偏好补足，取消参考库存则不影响原有轮换', () => {
  const items = stock('三文鱼', '西红柿', '糙米', '草莓', '酸奶');
  const start = '2026-12-14';
  const plan = fitness.buildWeek({ ...settings, stockMode: 'prefer' }, start, items);
  for (const { meals } of plan.days) {
    for (const meal of meals.slice(1, 3)) {
      assert.ok(['salmon', 'tomato', 'brownRice'].every(id => foodIds(meal).includes(id)));
    }
    assert.ok(foodIds(meals[3]).includes('strawberry'));
  }
  const noStock = fitness.buildWeek(settings, start);
  assert.deepEqual(fitness.buildWeek({ ...settings, stockMode: 'ignore' }, start, items).days, noStock.days);
  const partial = fitness.buildWeek({ ...settings, likedFoods: ['beef'], excludedFoods: ['milk', 'egg', 'shrimp'] },
    start, stock('西红柿', '虾仁', '牛奶', '鸡蛋'));
  for (const { meals } of partial.days) {
    assert.ok(meals.slice(1, 3).every(m => foodIds(m).includes('tomato') && foodIds(m).includes('beef')));
    assert.ok(meals.flatMap(foodIds).every(id => !['milk', 'egg', 'shrimp'].includes(id)));
  }
});

test('只用库存时按就餐日和今天较晚的日期检查到期，固定餐需整周可用，缺少类别给出提示', () => {
  const s = { ...settings, stockMode: 'only' };
  const items = [...stock('大米', '西红柿', '鸡胸肉'), { name: '芦笋', quantity: 1, expires_at: '2026-12-16' }];
  const plan = fitness.buildWeek(s, '2026-12-14', items, '2026-12-15');
  const ids = day => day.meals.flatMap(foodIds);
  assert.ok(plan.days.slice(0, 3).some(day => ids(day).includes('asparagus')));
  assert.ok(plan.days.slice(3).every(day => !ids(day).includes('asparagus')));
  for (const day of plan.days) {
    assert.ok(ids(day).every(id => ['rice', 'tomato', 'chicken', 'asparagus'].includes(id)));
  }
  assert.ok(fitness.buildWeek(s, '2026-12-14', items, '2026-12-17').days.every(day => !ids(day).includes('asparagus')));
  const fixed = fitness.buildWeek({ ...s, mealMode: 'fixed' }, '2026-12-14', items);
  assert.ok(fixed.days.every(day => !ids(day).includes('asparagus')));
  assert.throws(() => fitness.buildWeek(s, '2026-12-14', stock('鸡胸肉', '番茄')), /主食/);
  assert.throws(() => fitness.buildWeek({ ...s, diet: 'vegetarian' }, '2026-12-14', items), /蛋白质/);
  assert.throws(() => fitness.buildWeek(s, '2026-12-14', stock('土豆', '豆腐')), /蔬菜/);
});

test('只用库存且食材周中到期时，提示轮换首个缺货日或固定菜单所需的截止日', () => {
  const s = { ...settings, stockMode: 'only' };
  const items = [...stock('大米', '番茄'), { name: '鸡胸肉', quantity: 1, expires_at: '2026-12-16' }];
  assert.throws(() => fitness.buildWeek(s, '2026-12-14', items), /12月17日.*蛋白质/);
  assert.throws(() => fitness.buildWeek({ ...s, mealMode: 'fixed' }, '2026-12-14', items), /周日.*12月20日.*蛋白质/);
});

test('只从喜欢的食材生成新搭配，换推荐也遵守限制，偏好冲突时不擅自加菜', () => {
  const likedFoods = ['quinoa', 'tofu', 'chicken', 'cod', 'asparagus', 'carrot', 'kiwi', 'milk'];
  const s = { ...settings, diet: 'vegetarian', onlyLiked: true, likedFoods, excludedFoods: ['egg', 'oil'] };
  const plan = fitness.buildWeek(s, '2026-12-14', stock('鸡蛋', '大米', '鸡胸肉', '食用油'));
  for (const meals of [...plan.days.map(d => d.meals), fitness.dayMeals(s, 3, new Set(['cod']))]) {
    assert.ok(meals.flatMap(foodIds).every(id => likedFoods.includes(id) && !['chicken', 'cod'].includes(id)));
    assert.ok(meals[1].name.includes('藜麦') && meals[1].name.includes('豆腐'));
    assert.ok(foodIds(meals[3]).includes('kiwi'));
    assert.ok(Math.abs(fitness.nutrients(meals.flatMap(m => m.foods)).kcal - 2000) < 40);
  }
  assert.throws(() => fitness.buildWeek({ ...s, likedFoods: [] }, '2026-12-14'), /喜欢/);
  assert.throws(() => fitness.buildWeek({ ...s, stockMode: 'only' }, '2026-12-14', stock('米', '豆腐', '芦笋')), /主食/);
});

test('每天固定同一套四餐，调整或打卡只改变对应副本，周训练照常轮换', () => {
  const s = { ...settings, mealMode: 'fixed' };
  const { days } = fitness.buildWeek(s, '2026-12-14');
  for (const day of days) assert.deepEqual(day.meals, days[0].meals);
  assert.deepEqual(days[0].meals, fitness.buildWeek(s, '2026-12-21').days[0].meals);
  assert.equal(days.filter(day => day.workout.minutes).length, 3);
  days[0].meals[0].done = true;
  days[0].meals[0].foods[0].grams = 999;
  assert.equal(days[1].meals[0].done, false);
  assert.notEqual(days[1].meals[0].foods[0].grams, 999);
});

test('手动固定一餐时保留其他已打卡的记录，分开保存每天的食材和其他餐次', () => {
  const { days } = fitness.buildWeek(settings, '2026-12-14');
  days[2].meals[1].done = true;
  const original = structuredClone(days);
  const meal = { name: '家常饭', foods: [{ id: 'rice', grams: 80 }] };
  fitness.setMeal(days, 1, 1, meal, true);
  assert.deepEqual(days[2], original[2]);
  assert.deepEqual(days[3].meals[0], original[3].meals[0]);
  assert.equal(days[0].meals[1].name, '家常饭');
  days[1].meals[1].foods[0].grams = 1;
  assert.equal(days[0].meals[1].foods[0].grams, 80);
  fitness.setMeal(days, 2, 1, { ...meal, name: '单独一餐' }, false);
  assert.equal(days[2].meals[1].name, '单独一餐');
  assert.equal(days[2].meals[1].done, true);
  assert.equal(days[0].meals[1].name, '家常饭');
});

test('可用食材很少时，早餐和加餐也能用米、蔬菜、肉组合，避免只吃白饭', () => {
  const s = { ...settings, stockMode: 'only' };
  const { days } = fitness.buildWeek(s, '2026-12-14', stock('大米', '鸡胸肉', '番茄'));
  for (const day of days) {
    assert.ok(day.meals.every(m => m.foods.length >= 2 && m.name !== '米饭'));
    assert.ok(Math.abs(fitness.nutrients(day.meals.flatMap(m => m.foods)).kcal - 2000) < 30);
  }
});

test('喜欢的组合有一套命中内置菜谱时，轮换仍会选用其他喜欢的食材', () => {
  const s = { ...settings, onlyLiked: true, likedFoods: ['rice', 'chicken', 'salmon', 'broccoli', 'carrot', 'asparagus'] };
  const plan = fitness.buildWeek(s, '2026-12-14');
  const ids = new Set(plan.days.flatMap(d => d.meals.slice(1, 3).flatMap(foodIds)));
  assert.deepEqual(ids, new Set(s.likedFoods));
  assert.ok(plan.days.every(d => d.meals[1].name !== d.meals[2].name));
});

test('同时有早餐和正餐食材时，早餐用燕麦、牛奶和鸡蛋，鸡胸肉与米饭留给正餐', () => {
  const items = stock('大米', '燕麦', '纯牛奶', '鸡蛋', '鸡胸肉', '西兰花', '苹果');
  for (const { meals } of fitness.buildWeek(settings, '2026-12-14', items).days) {
    assert.deepEqual(foodIds(meals[0]), ['oats', 'milk', 'egg']);
    for (const meal of meals.slice(1, 3)) {
      assert.deepEqual(foodIds(meal).slice(0, 3), ['rice', 'chicken', 'broccoli']);
      assert.match(meal.name, /西兰花.*鸡胸.*饭/);
    }
  }
});

test('库存可配早餐时避免另配未选的坚果', () => {
  const items = stock('玉米', '牛奶', '西红柿', '豆腐');
  const { days } = fitness.buildWeek(settings, '2026-12-14', items);
  for (const day of days) {
    assert.deepEqual(foodIds(day.meals[0]), ['corn', 'milk']);
  }
});

test('只有米、番茄和鸡蛋也能生成四餐，鸡蛋按整颗，热量随目标调整', () => {
  for (const kcal of [1400, 2000, 4000]) {
    const s = { ...settings, kcal, protein: kcal / 20, onlyLiked: true, likedFoods: ['rice', 'tomato', 'egg'] };
    const plan = fitness.buildWeek(s, '2026-12-14');
    for (const day of fitness.cleanPlan(plan).days) {
      const items = day.meals.flatMap(m => m.foods);
      assert.ok(items.every(f => s.likedFoods.includes(f.id) && (f.id !== 'egg' || f.grams % 50 === 0)));
      assert.ok(Math.abs(fitness.nutrients(items).kcal - kcal) < 0.04 * kcal);
    }
  }
});

test('只保存合法的饮食偏好，不写入库存、身体资料或任意字段，兼容旧周计划', () => {
  const s = { ...settings, stockMode: 'prefer', mealMode: 'fixed', likedFoods: ['cod', 'rice'], excludedFoods: ['soy'], onlyLiked: false };
  const plan = fitness.buildWeek({ ...s, items: stock('糙米'), ...sample }, '2026-12-14');
  assert.deepEqual(fitness.cleanPlan(plan).settings, s);
  for (const bad of [
    { stockMode: true }, { mealMode: 'random' }, { onlyLiked: 1 }, { likedFoods: 'egg' },
    { likedFoods: ['constructor'] }, { excludedFoods: [null] }, { excludedFoods: ['cod'] },
    { likedFoods: ['rice', 'rice'] }, { likedFoods: [], onlyLiked: true },
  ]) {
    assert.throws(() => fitness.cleanPlan({ ...plan, settings: { ...s, ...bad } }), Error, JSON.stringify(bad));
  }
});

test('食材按实际克数换算，热量和三项营养素都计入合计', () => {
  const foods = [{ id: 'rice', grams: 50 }, { id: 'oil', grams: 5 }];
  assert.deepEqual(fitness.nutrients(foods), { kcal: 228, protein: 3.6, fat: 5.4, carbs: 40 });
});

test('一周每天有三餐与加餐，份量随目标变化且餐品有轮换', () => {
  for (const kcal of [1400, 2000, 2800, 4000]) {
    const { days } = fitness.buildWeek({ ...settings, kcal, protein: kcal / 20 }, '2026-12-14');
    assert.equal(days.length, 7);
    assert.ok(new Set(days.map(d => d.meals[1].name)).size >= 5);
    for (const day of days) {
      assert.equal(day.meals.length, 4);
      assert.ok(day.meals.every(m => !m.done && m.name && m.foods.every(f => f.grams > 0)));
      const nutrition = fitness.nutrients(day.meals.flatMap(m => m.foods));
      assert.ok(Math.abs(nutrition.kcal - kcal) < 0.04 * kcal, JSON.stringify(nutrition));
    }
  }
});

test('蛋奶素排除肉鱼虾，按蛋白质目标调整配餐，下周更换组合', () => {
  const plan = (protein, start) => fitness.buildWeek({ ...settings, diet: 'vegetarian', protein }, start).days;
  const { nutrients } = fitness;
  const higher = plan(125, '2026-12-14'), lower = plan(80, '2026-12-14');
  assert.notEqual(higher[0].meals[1].name, plan(125, '2026-12-21')[0].meals[1].name);
  for (const [i, day] of higher.entries()) {
    const foods = day.meals.flatMap(m => m.foods);
    assert.ok(foods.every(f => !/鸡胸|肉|鱼|虾/.test(fitness.foods[f.id].name)));
    assert.ok(nutrients(foods).protein > nutrients(lower[i].meals.flatMap(m => m.foods)).protein);
    assert.ok(Math.abs(nutrients(foods).kcal - 2000) < 80);
  }
});

test('每周训练次数包含恢复日，徒手计划无需哑铃，打卡互不影响', () => {
  for (const sessions of [1, 2, 3, 4, 5]) {
    const { days } = fitness.buildWeek({ ...settings, sessions }, '2026-12-14');
    const active = days.filter(d => d.workout.minutes > 0);
    assert.equal(active.length, sessions);
    for (const { workout } of active) {
      assert.equal(workout.done, false);
      assert.ok(workout.moves.length && !workout.moves.join('').includes('哑铃'));
    }
    days[0].workout.done = true;
    assert.equal(days[1].workout.done, false);
  }
  const { days } = fitness.buildWeek({ ...settings, equipment: 'dumbbell', goal: 'bulk' }, '2026-12-14');
  assert.ok(days.some(d => d.workout.moves.join('').includes('哑铃')));
});

test('周计划只保存目标和安排，去掉额外身体资料，保留自定义训练和打卡', () => {
  const plan = fitness.buildWeek({ ...settings, ...sample }, '2026-12-14');
  plan.days[0].workout = { name: ' 游泳 ', minutes: 35, moves: ['热身', '自由泳', '慢游放松'], done: true };
  plan.days[1].meals[0].done = true;
  const saved = fitness.cleanPlan(plan);
  assert.deepEqual(saved.settings, settings);
  assert.equal(saved.days[0].workout.name, '游泳');
  assert.deepEqual(saved.days[0].workout.moves, ['热身', '自由泳', '慢游放松']);
  assert.ok(saved.days[0].workout.done && saved.days[1].meals[0].done);
});

test('拒绝损坏的整周数据、食材、训练、打卡和异常目标', () => {
  for (const change of [
    p => p.days.pop(), p => p.days[0].meals.splice(1, 1), p => p.settings.kcal = 0,
    p => p.settings.diet = 'other', p => p.settings.sessions = 8, p => p.settings.goal = ['bulk'],
    p => p.days[0].meals[0].foods[0].id = 'constructor', p => p.days[0].meals[0].foods[0].grams = -1,
    p => p.days[0].meals[0].name = ' ', p => p.days[0].meals[0].done = 1,
    p => p.days[0].workout.minutes = -1, p => p.days[0].workout.moves = ['x'.repeat(101)],
    p => p.days[0].workout.moves = [], p => p.days[0].workout.done = 'true',
  ]) {
    const plan = fitness.buildWeek({ ...settings }, '2026-12-14');
    change(plan);
    assert.throws(() => fitness.cleanPlan(plan), e => e.constructor === Error, String(change));
  }
});

test('维持体重的常用目标下，每天蛋白质接近目标，鸡蛋按整颗配，午晚餐搭配不同', () => {
  for (const diet of ['mixed', 'vegetarian']) {
    const s = { ...settings, diet, kcal: 2556, protein: 112 };
    for (const day of fitness.buildWeek(s, '2026-12-14').days) {
      const items = day.meals.flatMap(m => m.foods);
      const total = fitness.nutrients(items);
      assert.ok(Math.abs(total.protein - 112) < 6, JSON.stringify(total));
      assert.ok(Math.abs(total.kcal - 2556) < 15);
      assert.ok(items.filter(f => f.id === 'egg').every(f => f.grams % 50 === 0));
      assert.ok(!day.meals.slice(1, 3).every(m => m.foods.some(f => f.id === 'noodles')));
    }
  }
});

test('连续锻炼日避免全身力量训练后又紧接下肢或上肢力量训练', () => {
  for (const goal of ['maintain', 'cut', 'bulk']) for (const sessions of [4, 5]) {
    const { days } = fitness.buildWeek({ ...settings, goal, sessions }, '2026-12-14');
    for (const [i, day] of days.entries()) {
      if (day.workout.name === '全身力量') {
        assert.ok(!/下肢|上肢|全身/.test(days[i + 1]?.workout.name), goal + sessions);
      }
    }
  }
});
