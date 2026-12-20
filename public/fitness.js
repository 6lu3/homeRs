// 浏览器负责估算和排计划，服务端复用同一份食材表和计划校验。
(function (root) {
  'use strict';

  const goals = { maintain: '维持体重', cut: '温和减脂', bulk: '增肌' };
  const activity = [1.2, 1.375, 1.55, 1.725, 1.9];

  function range(n, min, max, label, integer = true) {
    if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
      throw new Error(label + '应在 ' + min + ' 到 ' + max + ' 之间' + (integer ? '，请填整数' : ''));
    }
    return n;
  }

  // fitness-nutrition 的 4/9/4 换算。优先用按体重估算的蛋白质，碳水补足余量。
  function targets({ kcal, goal, protein }) {
    if (typeof goal !== 'string' || !Object.hasOwn(goals, goal)) throw new Error('请选择目标');
    range(kcal, 1400, 4000, '每日热量');
    range(protein, 30, Math.min(250, Math.floor(kcal * 0.3 / 4)), '蛋白质克数');
    const fatKcal = kcal * (goal === 'bulk' ? 0.25 : 0.30);
    return { kcal, protein, fat: Math.round(fatKcal / 9), carbs: Math.round((kcal - 4 * protein - fatKcal) / 4) };
  }

  // Mifflin-St Jeor，选用技能中的温和档。BMI 只作参考，不能反映体脂率。
  function estimate({ sex, age, weight, height, activity: level }, goal) {
    if (!['M', 'F'].includes(sex)) throw new Error('请选择计算用的性别');
    range(age, 18, 100, '年龄');
    range(weight, 35, 250, '体重', false);
    range(height, 120, 230, '身高', false);
    range(level, 1, 5, '活动量');
    const bmi = weight / (height / 100) ** 2;
    const basal = 10 * weight + 6.25 * height - 5 * age + (sex === 'M' ? 5 : -161);
    const tdee = Math.round(basal * activity[level - 1]);
    const kcal = tdee + (goal === 'cut' ? -250 : goal === 'bulk' ? 250 : 0);
    if (goal === 'cut' && bmi < 18.5) throw new Error('体重偏低，不建议减脂。请改用维持目标或咨询专业人士。');
    if (kcal < Math.max(1400, basal) || kcal > 4000) {
      throw new Error('热量估算超出通用计划的适用范围，请核对资料、调整目标或咨询营养师。');
    }
    const protein = Math.min(Math.round(weight * (goal === 'maintain' ? 1.6 : 1.8)), Math.floor(kcal * 0.3 / 4), 250);
    return { bmr: Math.round(basal), tdee, bmi: +bmi.toFixed(1), ...targets({ kcal, goal, protein }) };
  }

  // 每 100 克可食部分的近似值，谷物按干重、肉菜按生重。键用于已保存的计划。
  function food(name, kcal, protein, fat, carbs) { return { name, kcal, protein, fat, carbs }; }
  const foods = {
    rice: food('大米', 365, 7.2, 0.8, 80),
    brownRice: food('糙米', 370, 7.9, 2.9, 77),
    noodles: food('挂面', 348, 11, 1.5, 72),
    oats: food('燕麦片', 379, 13.2, 6.5, 67.7),
    bread: food('全麦面包', 250, 12, 4, 43),
    corn: food('玉米粒', 86, 3.3, 1.4, 19),
    sweetPotato: food('红薯', 86, 1.6, 0.1, 20),
    potato: food('土豆', 77, 2, 0.1, 17.5),
    purplePotato: food('紫薯', 82, 1.5, 0.1, 19),
    yam: food('山药', 57, 1.9, 0.2, 12.4),
    millet: food('小米', 361, 9, 3.1, 75),
    bun: food('馒头', 223, 7, 1.1, 47),
    soba: food('荞麦面', 344, 12, 2, 69),
    pasta: food('意面', 357, 12.5, 1.5, 72),
    quinoa: food('藜麦', 368, 14, 6, 64),
    milk: food('牛奶', 61, 3.2, 3.3, 4.8),
    yogurt: food('原味酸奶', 63, 5.3, 1.6, 7),
    soy: food('无糖豆浆', 33, 3, 1.8, 1.7),
    egg: food('鸡蛋', 143, 12.6, 9.5, 0.7),
    tofu: food('北豆腐', 116, 12.2, 6.5, 2.5),
    beanCurd: food('豆腐干', 152, 16, 8, 4),
    softTofu: food('嫩豆腐', 57, 6.2, 2.5, 2.4),
    tofuSkin: food('千张', 262, 24.5, 16, 5.5),
    edamame: food('毛豆仁', 131, 13, 5, 10.5),
    chicken: food('鸡胸肉', 120, 22.5, 2.6, 0),
    beef: food('瘦牛肉', 137, 21, 5.6, 0),
    pork: food('猪里脊肉', 143, 21, 6, 0),
    shrimp: food('虾仁', 85, 20, 0.5, 0.2),
    fish: food('鲈鱼', 100, 18, 3, 0),
    chickenLeg: food('去皮鸡腿肉', 121, 19.7, 4.1, 0),
    lamb: food('瘦羊肉', 118, 20.5, 3.9, 0),
    salmon: food('三文鱼', 208, 20.4, 13.4, 0),
    cod: food('鳕鱼', 82, 17.8, 0.7, 0),
    squid: food('鱿鱼', 92, 15.6, 1.4, 3.1),
    tomato: food('番茄', 18, 0.9, 0.2, 3.9),
    carrot: food('胡萝卜', 41, 0.9, 0.2, 9.6),
    broccoli: food('西兰花', 34, 2.8, 0.4, 6.6),
    spinach: food('菠菜', 23, 2.9, 0.4, 3.6),
    cabbage: food('小白菜', 13, 1.5, 0.2, 2.2),
    pepper: food('彩椒', 31, 1, 0.3, 6),
    mushroom: food('鲜香菇', 34, 2.2, 0.5, 6.8),
    cucumber: food('黄瓜', 15, 0.7, 0.1, 3.6),
    lettuce: food('生菜', 15, 1.4, 0.2, 2.9),
    napa: food('大白菜', 16, 1.2, 0.2, 3.2),
    kale: food('卷心菜', 25, 1.3, 0.1, 5.8),
    cauliflower: food('花菜', 25, 1.9, 0.3, 5),
    celery: food('芹菜', 16, 0.7, 0.2, 3),
    greenPepper: food('青椒', 22, 1, 0.2, 5.4),
    onion: food('洋葱', 40, 1.1, 0.1, 9.3),
    eggplant: food('茄子', 25, 1, 0.2, 5.9),
    zucchini: food('西葫芦', 17, 1.2, 0.3, 3.1),
    pumpkin: food('南瓜', 26, 1, 0.1, 6.5),
    winterMelon: food('冬瓜', 13, 0.4, 0.2, 3),
    radish: food('白萝卜', 18, 0.6, 0.1, 4.1),
    asparagus: food('芦笋', 20, 2.2, 0.1, 3.9),
    greenBean: food('四季豆', 31, 1.8, 0.2, 7),
    bokChoy: food('油菜', 23, 1.8, 0.5, 3.8),
    enoki: food('金针菇', 32, 2.4, 0.4, 6),
    oyster: food('杏鲍菇', 35, 1.3, 0.1, 8.3),
    apple: food('苹果', 52, 0.3, 0.2, 14),
    banana: food('香蕉', 89, 1.1, 0.3, 23),
    orange: food('橙子', 47, 0.9, 0.1, 12),
    pear: food('梨', 51, 0.3, 0.1, 13),
    kiwi: food('猕猴桃', 61, 1.1, 0.5, 15),
    blueberry: food('蓝莓', 57, 0.7, 0.3, 14.5),
    strawberry: food('草莓', 32, 0.7, 0.3, 7.7),
    grape: food('葡萄', 69, 0.7, 0.2, 18),
    peach: food('桃子', 39, 0.9, 0.3, 9.5),
    mango: food('芒果', 60, 0.8, 0.4, 15),
    walnut: food('核桃仁', 654, 15, 65, 14),
    almond: food('巴旦木', 579, 21, 50, 22),
    peanut: food('花生仁', 567, 25.8, 49.2, 16),
    cashew: food('腰果', 553, 18, 44, 30),
    oil: food('食用油', 900, 0, 100, 0),
  };

  const groups = {
    grain: ['主食', 'rice brownRice noodles oats bread corn sweetPotato potato purplePotato yam millet bun soba pasta quinoa'],
    meat: ['肉类与水产', 'chicken chickenLeg beef pork lamb shrimp fish salmon cod squid'],
    bean: ['蛋与豆制品', 'egg tofu beanCurd softTofu tofuSkin edamame'],
    drink: ['奶与豆浆', 'milk yogurt soy'],
    veg: ['蔬菜与菌菇', 'tomato carrot broccoli spinach cabbage pepper mushroom cucumber lettuce napa kale cauliflower celery greenPepper onion eggplant zucchini pumpkin winterMelon radish asparagus greenBean bokChoy enoki oyster'],
    fruit: ['水果', 'apple banana orange pear kiwi blueberry strawberry grape peach mango'],
    nut: ['坚果', 'walnut almond peanut cashew'],
    oil: ['油脂', 'oil'],
  };
  const foodGroups = Object.entries(groups).map(([key, [name, ids]]) => ({ key, name, ids: ids.split(' ') }));
  const aliases = {
    rice: '米 白米 粳米 东北大米', noodles: '面条 干面条', oats: '燕麦 即食燕麦片 燕麦麦片',
    bread: '全麦吐司 全麦吐司面包', corn: '玉米 甜玉米', sweetPotato: '地瓜 番薯', potato: '马铃薯 洋芋',
    soba: '荞麦面条', pasta: '意大利面', milk: '纯牛奶 鲜奶 鲜牛奶 全脂牛奶', yogurt: '酸奶 无糖酸奶',
    soy: '豆浆', egg: '蛋 土鸡蛋 鲜鸡蛋', tofu: '老豆腐 硬豆腐 豆腐', beanCurd: '豆干 香干',
    softTofu: '南豆腐', tofuSkin: '豆腐皮 百叶', edamame: '毛豆',
    chicken: '鸡胸 鸡脯肉 鸡胸脯肉', chickenLeg: '鸡腿肉 鸡腿', beef: '牛肉 牛里脊 牛肉片',
    pork: '里脊 里脊肉 猪里脊 瘦猪肉', lamb: '羊肉 羊肉片', shrimp: '虾 大虾 鲜虾 鲜虾仁',
    salmon: '三文鱼柳', cod: '鳕鱼柳', tomato: '西红柿', broccoli: '西蓝花', cabbage: '青菜 小青菜',
    pepper: '甜椒', mushroom: '香菇', napa: '白菜', kale: '包菜 圆白菜 卷心白', cauliflower: '菜花 花椰菜',
    bokChoy: '上海青 小油菜', orange: '橙 脐橙', kiwi: '奇异果', peach: '桃 水蜜桃', grape: '提子',
    walnut: '核桃', peanut: '花生 花生米', oil: '橄榄油 菜籽油 花生油 玉米油 葵花籽油 大豆油',
  };
  const foodNames = new Map();
  for (const [id, food] of Object.entries(foods)) {
    foodNames.set(food.name, id);
    for (const alias of aliases[id]?.split(' ') || []) foodNames.set(alias, id);
  }

  function foodChoices(diet, search = '') {
    const query = search.replace(/\s/g, '');
    return foodGroups.filter(g => diet !== 'vegetarian' || g.key !== 'meat')
      .flatMap(g => g.ids).filter(id => foods[id].name.includes(query) || aliases[id]?.includes(query));
  }

  // 库存只按完整品名匹配，避免把「番茄酱」等误认成生鲜。到期当天仍计入。
  function stockFoodId(item, date) {
    if (!(item.quantity > 0) || item.deleted_at || (item.expires_at && item.expires_at < date)) return;
    const name = item.name.replace(/\s/g, '').replace(/^(冷冻|冷藏|新鲜|冰鲜|冻)/, '').replace(/\d+(\.\d+)?(kg|g|克|千克|斤|毫升|ml)$/i, '');
    return foodNames.get(name);
  }

  function stockFoods(items, date) {
    return new Set(items.map(it => stockFoodId(it, date)).filter(Boolean));
  }

  function stockLinks(items, date) {
    const links = new Map();
    for (const item of items) {
      const id = stockFoodId(item, date);
      if (id) links.set(id, links.has(id) ? null : item.id);
    }
    return links;
  }

  function nutrients(items) {
    const result = { kcal: 0, protein: 0, fat: 0, carbs: 0 };
    for (const { id, grams } of items) {
      for (const key of Object.keys(result)) result[key] += foods[id][key] * grams / 100;
    }
    for (const key of Object.keys(result)) result[key] = +result[key].toFixed(key === 'kcal' ? 0 : 1);
    return result;
  }

  const breakfasts = [
    ['香蕉牛奶燕麦碗', { oats: 55, milk: 200, banana: 80, egg: 50, walnut: 8 }],
    ['鸡蛋三明治配豆浆', { bread: 95, egg: 100, cucumber: 60, soy: 250 }],
    ['红薯鸡蛋配酸奶', { sweetPotato: 220, egg: 100, yogurt: 180, almond: 10 }],
    ['苹果核桃酸奶燕麦', { oats: 55, yogurt: 220, apple: 120, walnut: 15 }],
    ['番茄鸡蛋汤面', { noodles: 80, egg: 100, tomato: 150, spinach: 60, oil: 4 }],
    ['玉米鸡蛋配牛奶', { corn: 200, egg: 100, milk: 220, almond: 10 }],
    ['香蕉坚果全麦吐司', { bread: 90, banana: 100, soy: 240, almond: 15 }],
  ];
  const snacks = [
    ['酸奶配苹果', { yogurt: 180, apple: 160 }],
    ['橙子与核桃', { orange: 180, walnut: 18 }],
    ['香蕉配豆浆', { banana: 130, soy: 250 }],
    ['酸奶坚果杯', { yogurt: 180, almond: 15 }],
  ];
  // 菜名、主食、蛋白质来源、蔬菜。
  const mixed = [
    ['西兰花鸡胸饭', 'rice', 'chicken', 'broccoli', 'carrot'],
    ['番茄牛肉面', 'noodles', 'beef', 'tomato', 'spinach'],
    ['香菇蒸鲈鱼配糙米饭', 'brownRice', 'fish', 'mushroom', 'cabbage'],
    ['鲜虾青菜面', 'noodles', 'shrimp', 'cabbage', 'mushroom'],
    ['彩椒里脊饭', 'rice', 'pork', 'pepper', 'broccoli'],
    ['番茄土豆炖牛肉饭', 'rice', 'beef', 'tomato', 'potato'],
    ['香菇鸡丁糙米饭', 'brownRice', 'chicken', 'mushroom', 'pepper'],
    ['清蒸鲈鱼配青菜饭', 'rice', 'fish', 'cabbage', 'carrot'],
    ['菠菜虾仁烩饭', 'rice', 'shrimp', 'spinach', 'tomato'],
    ['黄瓜肉丝拌面', 'noodles', 'pork', 'cucumber', 'carrot'],
  ];
  const vegetarian = [
    ['香菇烧豆腐饭', 'rice', 'tofu', 'mushroom', 'cabbage'],
    ['彩椒香干糙米饭', 'brownRice', 'beanCurd', 'pepper', 'broccoli'],
    ['番茄豆腐面', 'noodles', 'tofu', 'tomato', 'spinach'],
    ['黄瓜豆干拌面', 'noodles', 'beanCurd', 'cucumber', 'carrot'],
    ['西兰花烩豆腐饭', 'rice', 'tofu', 'broccoli', 'carrot'],
    ['青菜香菇豆干饭', 'rice', 'beanCurd', 'cabbage', 'mushroom'],
    ['彩椒豆腐糙米饭', 'brownRice', 'tofu', 'pepper', 'tomato'],
  ];

  const portion = (id, grams) => ({ id, grams: Math.max(1, Math.round(grams)) });
  function scaledMeal([name, recipe], kcal) {
    const base = Object.entries(recipe).map(([id, g]) => portion(id, g));
    const total = nutrients(base).kcal;
    const eggGrams = Math.max(1, Math.round((recipe.egg || 0) * kcal / total / 50)) * 50;
    const scale = recipe.egg ? (kcal - eggGrams * foods.egg.kcal / 100) / (total - recipe.egg * foods.egg.kcal / 100) : kcal / total;
    return { name, done: false, foods: base.map(f => portion(f.id, f.id === 'egg' ? eggGrams : f.grams * scale)) };
  }

  // 先扣除蔬菜和油，再按主食与肉/豆制品各自每千卡的蛋白质配平。保留主食和配菜的基本份量。
  function mainMeal([name, staple, source, green, veg], kcal, protein, fat, useOil = true) {
    const sides = veg ? [portion(green, 140), portion(veg, 100)] : [portion(green, 200)];
    const other = nutrients(sides);
    const grain = foods[staple], main = foods[source];
    const grainRatio = grain.protein / grain.kcal, mainRatio = main.protein / main.kcal;
    const remaining = kcal - other.kcal;
    // 先估算油量，再扣除油的热量配平。肉或豆制品至少 40 克，主食保留至少四分之一。
    function sourceShare(available) {
      const share = (protein - other.protein - available * grainRatio) / (mainRatio - grainRatio);
      if (source === 'egg') return main.kcal * (share > main.kcal * 0.75 ? 1 : 0.5);
      return Math.min(available * 0.75, main.kcal * 3.5, Math.max(main.kcal * 0.4, share));
    }
    const base = sourceShare(remaining);
    const baseFat = base * main.fat / main.kcal + (remaining - base) * grain.fat / grain.kcal;
    const oil = useOil ? portion('oil', Math.min(20, Math.max(3, fat - other.fat - baseFat))) : null;
    const available = remaining - (oil?.grams || 0) * 9;
    const sourceKcal = sourceShare(available), grainKcal = available - sourceKcal;
    return { name, done: false, foods: [
      portion(staple, grainKcal * 100 / grain.kcal), portion(source, sourceKcal * 100 / main.kcal), ...sides, ...(oil ? [oil] : []),
    ] };
  }

  const stapleNames = {
    rice: '米饭', brownRice: '糙米饭', millet: '小米粥', quinoa: '藜麦饭', oats: '燕麦粥',
    corn: '玉米', noodles: '面条', sweetPotato: '蒸红薯', purplePotato: '蒸紫薯', yam: '蒸山药',
  };
  const dishFood = id => stapleNames[id] || foods[id].name;
  const pick = (list, i) => list.length ? list[i % list.length] : undefined;
  const morningGrains = ['oats', 'bread', 'sweetPotato', 'corn', 'bun', 'millet', 'purplePotato', 'yam'];

  // 先应用硬性限制。每一类食材单独选，某一类缺货时仍可用其他类别的库存。
  function mealChoices(settings, stock, mealDate) {
    const { diet, stockMode, onlyLiked, likedFoods = [], excludedFoods = [] } = settings;
    if (onlyLiked && !likedFoods.length) throw new Error('请先选择喜欢的食材。');
    const allowed = new Set(foodChoices(diet).filter(id => !excludedFoods.includes(id)
      && (!onlyLiked || likedFoods.includes(id)) && (stockMode !== 'only' || stock.has(id))));
    const scores = id => Number(likedFoods.includes(id)) + (stockMode !== 'ignore' && stock.has(id) ? 2 : 0);
    const priority = ids => ids.some(id => scores(id) > 0);
    const group = key => foodGroups.find(g => g.key === key).ids.filter(id => allowed.has(id));
    function best(ids, fallback = ids) {
      const score = Math.max(0, ...ids.map(scores));
      return score ? ids.filter(id => scores(id) === score) : fallback.filter(id => allowed.has(id));
    }
    const grain = group('grain'), veg = group('veg');
    const source = [...group('meat'), ...group('bean')];
    const missing = [];
    if (!grain.length) missing.push('主食');
    if (!source.length) missing.push('蛋白质来源（蛋、豆制品或肉类水产）');
    if (!veg.length) missing.push('蔬菜');
    if (missing.length) {
      let context = '';
      if (stockMode === 'only' && mealDate) {
        const date = Number(mealDate.slice(5, 7)) + '月' + Number(mealDate.slice(8)) + '日';
        context = settings.mealMode === 'fixed' ? '固定菜单需要食材能用到周日（' + date + '）。' : date + '起，';
      }
      throw new Error(context + '还缺' + missing.join('、') + '。请补充食材或放宽选择范围。');
    }

    // 未指定偏好的类别沿用家常组合，已选的食材可自由搭配，不要求命中整道菜谱。
    const mains = diet === 'vegetarian' ? vegetarian : mixed;
    // 同等偏好下优先按餐次分配，只有一种可选时允许重复。
    function prefer(ids, predicate) {
      const preferred = ids.filter(predicate);
      return preferred.length ? preferred : ids;
    }
    const staples = prefer(best(grain, ['rice', 'noodles', 'brownRice']), id => !['oats', 'bread'].includes(id));
    const proteins = prefer(best(source, [...new Set(mains.map(m => m[2]))]), id => id !== 'egg');
    const greens = best(veg);
    const pool = priority([...grain, ...source, ...veg]) ? [] :
      mains.filter(([, ...ids]) => ids.every(id => allowed.has(id)));
    function main(i) {
      if (pool.length) return pick(pool, i);
      const g = pick(staples.length ? staples : grain, i);
      const p = pick(proteins.length ? proteins : source, i);
      const v = pick(greens, i), side = greens.length > 1 ? pick(greens, i + 1) : null;
      const template = mains.find(([, staple, protein, green, extra]) =>
        g === staple && p === protein && v === green && side === extra);
      if (template) return template;
      const name = foods[v].name + foods[p].name + '配' + dishFood(g);
      return [name, g, p, v, side];
    }
    const drinks = best(group('drink')), fruits = best(group('fruit')), nuts = best(group('nut'));
    const morning = prefer(best(grain, morningGrains), id => morningGrains.includes(id));
    const grainAt = i => pick(morning.length ? morning : grain, i);
    const suitable = recipes => recipes.filter(([, recipe]) => Object.keys(recipe).every(id => allowed.has(id)));
    const breakfastPool = suitable(breakfasts), snackPool = suitable(snacks);
    function breakfast(i) {
      if (breakfastPool.length && !priority([...grain, ...drinks, ...fruits, ...nuts, ...group('bean')])) return pick(breakfastPool, i);
      const g = grainAt(i), d = pick(drinks, i);
      const recipe = { [g]: Math.round(26000 / foods[g].kcal) };
      if (d) recipe[d] = 200;
      if (allowed.has('egg') && (scores('egg') || !d)) recipe.egg = 50;
      else if (fruits.length && priority(fruits)) recipe[pick(fruits, i)] = 100;
      else if (nuts.length && (priority(nuts) || !d)) recipe[pick(nuts, i)] = 12;
      if (Object.keys(recipe).length === 1) {
        const [, , p, v] = main(i);
        recipe[p] = 75;
        recipe[v] = 100;
      }
      return [Object.keys(recipe).map(dishFood).join(' · '), recipe];
    }
    function snack(i) {
      if (snackPool.length && !priority([...drinks, ...fruits, ...nuts])) return pick(snackPool, i);
      const recipe = {};
      if (fruits.length) recipe[pick(fruits, i)] = 140;
      if (drinks.length) recipe[pick(drinks, i)] = 160;
      if (nuts.length && (!drinks.length || priority(nuts))) recipe[pick(nuts, i)] = 15;
      if (Object.keys(recipe).length < 2) {
        const g = grainAt(i + 1);
        if (!Object.keys(recipe).length) {
          const v = pick(greens, i);
          const name = g === 'rice' || g === 'brownRice' ? '饭团' : dishFood(g);
          return [foods[v].name + name, { [g]: Math.round(15000 / foods[g].kcal), [v]: 75 }];
        }
        recipe[g] = Math.round(10000 / foods[g].kcal);
      }
      return [Object.keys(recipe).map(dishFood).join(' · '), recipe];
    }
    return { breakfast, snack, main, useOil: allowed.has('oil') };
  }

  function dayMeals(settings, offset, stock = new Set(), mealDate) {
    const { kcal, protein, fat } = targets(settings);
    const choices = mealChoices(settings, stock, mealDate);
    const breakfast = scaledMeal(choices.breakfast(offset), kcal * 0.25);
    const snack = scaledMeal(choices.snack(offset), kcal * 0.1);
    const other = nutrients([...breakfast.foods, ...snack.foods]);
    const main = (dish, ratio) => mainMeal(dish, (kcal - other.kcal) * ratio,
      (protein - other.protein) * ratio, (fat - other.fat) * ratio, choices.useOil);
    const lunch = choices.main(offset);
    let dinner = choices.main(offset + 3);
    if (dinner[0] === lunch[0]) dinner = choices.main(offset + 1);
    return [breakfast, main(lunch, 0.53), main(dinner, 0.47), snack];
  }

  function setMeal(days, index, slot, meal, repeat) {
    days.forEach((day, i) => {
      const current = day.meals[slot];
      if (i !== index && (!repeat || current.done)) return;
      current.name = meal.name;
      current.foods = meal.foods.map(f => ({ ...f }));
    });
  }

  function workouts({ equipment, goal }) {
    const weights = equipment === 'dumbbell';
    const sets = goal === 'bulk' ? 3 : 2;
    const reps = (name, count) => name + ' · ' + sets + ' 组 × ' + count;
    return [
      { name: '全身力量', minutes: sets === 3 ? 35 : 25, moves: [
        reps(weights ? '哑铃杯式深蹲' : '徒手深蹲', '10 次'),
        reps(weights ? '哑铃地板卧推' : '靠墙俯卧撑', '10 次'),
        reps(weights ? '单臂哑铃划船' : '俯卧 W 抬臂', weights ? '每侧 10 次' : '10 次'),
        reps('臀桥', '12 次'), reps('平板支撑', '20 秒'),
      ] },
      { name: '下肢与核心', minutes: sets === 3 ? 30 : 25, moves: [
        reps(weights ? '哑铃罗马尼亚硬拉' : '徒手髋铰链', '10 次'),
        reps('扶墙分腿蹲', '每侧 8 次'), reps('站姿提踵', '12 次'),
        reps('仰卧死虫式', '每侧 8 次'), reps('跪姿鸟狗式', '每侧 8 次'),
      ] },
      { name: '上肢与背部', minutes: sets === 3 ? 30 : 25, moves: [
        reps('靠墙俯卧撑', '10 次'), reps(weights ? '哑铃俯身划船' : '俯卧 Y 抬臂', '10 次'),
        reps(weights ? '坐姿哑铃推举' : '靠墙滑臂', '10 次'), reps('屈膝侧支撑', '每侧 15 秒'),
      ] },
      { name: '有氧快走', minutes: goal === 'cut' ? 40 : 30, moves: [
        '慢走热身 · 5 分钟', '快走 · ' + (goal === 'cut' ? 30 : 20) + ' 分钟，保持能说短句的速度', '慢走放松 · 5 分钟',
      ] },
      { name: '休息日', minutes: 0, moves: [] },
    ];
  }

  function buildWeek(settings, start, items = [], today = start) {
    const routines = workouts(settings);
    const schedules = [
      [], [0], [0, 3], [0, 2, 4], [0, 1, 3, 5], [0, 1, 2, 4, 5],
    ];
    // 连续的训练日交替安排上下肢，或穿插有氧。
    const strength = settings.goal !== 'bulk' ? [0, 3, 0, 3, 2]
      : settings.sessions <= 3 ? [0, 1, 2] : [1, 2, 3, 0, 3];
    const rotation = Math.floor(Date.parse(start) / (7 * 86400000));
    const fixed = settings.mealMode === 'fixed';
    const days = Array.from({ length: 7 }, (_, i) => {
      const slot = schedules[settings.sessions].indexOf(i);
      const routine = routines[slot === -1 ? 4 : strength[slot]];
      const workout = { ...routine, moves: [...routine.moves], done: false };
      // 固定搭配采用整周均未过期的库存，不在计划中存储库存快照。
      const date = new Date(Date.parse(start) + (fixed ? 6 : i) * 86400000).toISOString().slice(0, 10);
      const stock = stockFoods(items, date > today ? date : today);
      return { meals: dayMeals(settings, fixed ? 0 : i + Math.abs(rotation), stock, date), workout };
    });
    return { settings, days };
  }

  // 用白名单重建整个快照，避免把计算器的身体资料或客户端的统计结果带入数据库。
  function text(value, max, label) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
      throw new Error(label + '不能为空，最多 ' + max + ' 字');
    }
    return value.trim();
  }

  function cleanMeal(meal) {
    if (!Array.isArray(meal?.foods) || !meal.foods.length || meal.foods.length > 15) throw new Error('每餐需要 1 到 15 种食材');
    if (typeof meal.done !== 'boolean') throw new Error('餐次打卡状态无效');
    const items = meal.foods.map(item => {
      if (typeof item?.id !== 'string' || !Object.hasOwn(foods, item.id)) throw new Error('请选择已有食材');
      return { id: item.id, grams: range(item.grams, 1, 3000, '每种食材克数') };
    });
    return { name: text(meal.name, 50, '餐名'), foods: items, done: meal.done };
  }

  function cleanWorkout(workout) {
    const minutes = range(workout?.minutes, 0, 300, '锻炼分钟数');
    if (typeof workout.done !== 'boolean' || (!minutes && workout.done)) throw new Error('训练打卡状态无效');
    if (!Array.isArray(workout.moves) || workout.moves.length > 15 || (minutes && !workout.moves.length)) {
      throw new Error('训练日需要 1 到 15 个动作');
    }
    const moves = workout.moves.map(move => text(move, 100, '每行动作'));
    return { name: text(workout.name, 50, '训练名称'), minutes, moves, done: workout.done };
  }

  // 新选项均为可选字段，旧计划打卡时不会新增或丢失设置。
  function cleanPreferences(settings) {
    const result = {};
    const enums = { stockMode: ['prefer', 'only', 'ignore'], mealMode: ['rotate', 'fixed'], onlyLiked: [true, false] };
    for (const [key, values] of Object.entries(enums)) {
      if (!Object.hasOwn(settings, key)) continue;
      if (!values.includes(settings[key])) throw new Error('请选择有效的配餐方式');
      result[key] = settings[key];
    }
    for (const key of ['likedFoods', 'excludedFoods']) {
      if (!Object.hasOwn(settings, key)) continue;
      const list = settings[key];
      if (!Array.isArray(list) || list.length > Object.keys(foods).length || new Set(list).size !== list.length ||
          list.some(id => typeof id !== 'string' || !Object.hasOwn(foods, id))) throw new Error('请选择列表中的食材');
      result[key] = [...list];
    }
    if (result.onlyLiked && !result.likedFoods?.length) throw new Error('请先选择喜欢的食材。');
    if (result.likedFoods?.some(id => result.excludedFoods?.includes(id))) throw new Error('同一种食材不能同时选择喜欢和不吃');
    return result;
  }

  function cleanPlan(plan) {
    if (!Array.isArray(plan?.days) || plan.days.length !== 7) throw new Error('计划需包含七天');
    const { goal, kcal, protein, diet, equipment, sessions } = plan.settings || {};
    targets({ goal, kcal, protein });
    if (!['mixed', 'vegetarian'].includes(diet)) throw new Error('请选择饮食偏好');
    if (!['home', 'dumbbell'].includes(equipment)) throw new Error('请选择器材');
    range(sessions, 1, 5, '每周锻炼次数');
    const days = plan.days.map(day => {
      if (!Array.isArray(day?.meals) || day.meals.length !== 4) throw new Error('每天需包含三餐及加餐');
      return { meals: day.meals.map(cleanMeal), workout: cleanWorkout(day.workout) };
    });
    return { settings: { goal, kcal, protein, diet, equipment, sessions, ...cleanPreferences(plan.settings) }, days };
  }

  const api = { goals, targets, estimate, foods, foodGroups, foodChoices, stockFoods, stockLinks, nutrients, dayMeals, setMeal, workouts, buildWeek, cleanPlan };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Fitness = api;
})(typeof window === 'undefined' ? globalThis : window);
