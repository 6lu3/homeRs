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
