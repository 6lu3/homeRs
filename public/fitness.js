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
    milk: food('牛奶', 61, 3.2, 3.3, 4.8),
    yogurt: food('原味酸奶', 63, 5.3, 1.6, 7),
    soy: food('无糖豆浆', 33, 3, 1.8, 1.7),
    egg: food('鸡蛋', 143, 12.6, 9.5, 0.7),
    tofu: food('北豆腐', 116, 12.2, 6.5, 2.5),
    beanCurd: food('豆腐干', 152, 16, 8, 4),
    chicken: food('鸡胸肉', 120, 22.5, 2.6, 0),
    beef: food('瘦牛肉', 137, 21, 5.6, 0),
    pork: food('猪里脊肉', 143, 21, 6, 0),
    shrimp: food('虾仁', 85, 20, 0.5, 0.2),
    fish: food('鲈鱼', 100, 18, 3, 0),
    tomato: food('番茄', 18, 0.9, 0.2, 3.9),
    carrot: food('胡萝卜', 41, 0.9, 0.2, 9.6),
    broccoli: food('西兰花', 34, 2.8, 0.4, 6.6),
    spinach: food('菠菜', 23, 2.9, 0.4, 3.6),
    cabbage: food('小白菜', 13, 1.5, 0.2, 2.2),
    pepper: food('彩椒', 31, 1, 0.3, 6),
    mushroom: food('鲜香菇', 34, 2.2, 0.5, 6.8),
    cucumber: food('黄瓜', 15, 0.7, 0.1, 3.6),
    apple: food('苹果', 52, 0.3, 0.2, 14),
    banana: food('香蕉', 89, 1.1, 0.3, 23),
    orange: food('橙子', 47, 0.9, 0.1, 12),
    walnut: food('核桃仁', 654, 15, 65, 14),
    almond: food('巴旦木', 579, 21, 50, 22),
    oil: food('食用油', 900, 0, 100, 0),
  };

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
  function mainMeal([name, staple, source, green, veg], kcal, protein, fat) {
    const sides = [portion(green, 140), portion(veg, 100)];
    const other = nutrients(sides);
    const grain = foods[staple], main = foods[source];
    const grainRatio = grain.protein / grain.kcal, mainRatio = main.protein / main.kcal;
    const remaining = kcal - other.kcal;
    // 先估算油量，再扣除油的热量配平。肉或豆制品至少 40 克，主食保留至少四分之一。
    function sourceShare(available) {
      const share = (protein - other.protein - available * grainRatio) / (mainRatio - grainRatio);
      return Math.min(available * 0.75, Math.max(main.kcal * 0.4, share));
    }
    const base = sourceShare(remaining);
    const baseFat = base * main.fat / main.kcal + (remaining - base) * grain.fat / grain.kcal;
    const oil = portion('oil', Math.min(20, Math.max(3, fat - other.fat - baseFat)));
    const available = remaining - oil.grams * 9;
    const sourceKcal = sourceShare(available), grainKcal = available - sourceKcal;
    return { name, done: false, foods: [
      portion(staple, grainKcal * 100 / grain.kcal), portion(source, sourceKcal * 100 / main.kcal), ...sides, oil,
    ] };
  }

  function dayMeals(settings, offset) {
    const { kcal, protein, fat } = targets(settings);
    const breakfast = scaledMeal(breakfasts[offset % breakfasts.length], kcal * 0.25);
    const snack = scaledMeal(snacks[offset % snacks.length], kcal * 0.1);
    const other = nutrients([...breakfast.foods, ...snack.foods]);
    const pool = settings.diet === 'vegetarian' ? vegetarian : mixed;
    const main = (i, ratio) => mainMeal(pool[i % pool.length], (kcal - other.kcal) * ratio,
      (protein - other.protein) * ratio, (fat - other.fat) * ratio);
    return [breakfast, main(offset, 0.53), main(offset + 3, 0.47), snack];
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

  function buildWeek(settings, start) {
    const routines = workouts(settings);
    const schedules = [
      [], [0], [0, 3], [0, 2, 4], [0, 1, 3, 5], [0, 1, 2, 4, 5],
    ];
    // 连续的训练日交替安排上下肢，或穿插有氧。
    const strength = settings.goal !== 'bulk' ? [0, 3, 0, 3, 2]
      : settings.sessions <= 3 ? [0, 1, 2] : [1, 2, 3, 0, 3];
    const rotation = Math.floor(Date.parse(start) / (7 * 86400000));
    const days = Array.from({ length: 7 }, (_, i) => {
      const slot = schedules[settings.sessions].indexOf(i);
      const routine = routines[slot === -1 ? 4 : strength[slot]];
      const workout = { ...routine, moves: [...routine.moves], done: false };
      return { meals: dayMeals(settings, i + Math.abs(rotation)), workout };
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
    return { settings: { goal, kcal, protein, diet, equipment, sessions }, days };
  }

  const api = { goals, targets, estimate, foods, nutrients, dayMeals, workouts, buildWeek, cleanPlan };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Fitness = api;
})(typeof window === 'undefined' ? globalThis : window);
