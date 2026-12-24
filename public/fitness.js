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
  const foods = {}, foodGroups = [], foodNames = new Map();
  // 分类、营养值和别名放在一起，搜索、库存匹配和手动选材共用同一张表。
  function addGroup(key, name, entries) {
    foodGroups.push({ key, name, ids: Object.keys(entries) });
    for (const [id, [label, kcal, protein, fat, carbs, aliases = '']] of Object.entries(entries)) {
      foods[id] = { name: label, kcal, protein, fat, carbs };
      foodNames.set(label, id);
      if (aliases) for (const alias of aliases.split(' ')) foodNames.set(alias, id);
    }
  }

  addGroup('grain', '主食', {
    rice: ['大米', 365, 7.2, 0.8, 80, '米 白米 粳米 东北大米'],
    brownRice: ['糙米', 370, 7.9, 2.9, 77],
    noodles: ['挂面', 348, 11, 1.5, 72, '面条 干面条'],
    oats: ['燕麦片', 379, 13.2, 6.5, 67.7, '燕麦 即食燕麦片 燕麦麦片'],
    bread: ['全麦面包', 250, 12, 4, 43, '全麦吐司 全麦吐司面包'],
    corn: ['玉米粒', 86, 3.3, 1.4, 19, '玉米 甜玉米'],
    sweetPotato: ['红薯', 86, 1.6, 0.1, 20, '地瓜 番薯'],
    potato: ['土豆', 77, 2, 0.1, 17.5, '马铃薯 洋芋'],
    purplePotato: ['紫薯', 82, 1.5, 0.1, 19],
    yam: ['山药', 57, 1.9, 0.2, 12.4],
    millet: ['小米', 361, 9, 3.1, 75],
    bun: ['馒头', 223, 7, 1.1, 47],
    soba: ['荞麦面', 344, 12, 2, 69, '荞麦面条'],
    pasta: ['意面', 357, 12.5, 1.5, 72, '意大利面'],
    quinoa: ['藜麦', 368, 14, 6, 64],
    blackRice: ['黑米', 341, 9.4, 2.5, 72.2, '黑香米'],
    glutinousRice: ['糯米', 350, 7.3, 1, 78.3, '江米'],
    redRice: ['红米', 355, 7.5, 2.4, 76.5, '红糙米'],
    buckwheat: ['荞麦米', 343, 13.3, 3.4, 71.5, '荞麦'],
    barley: ['薏米', 357, 12.8, 3.3, 71.1, '薏仁 薏苡仁'],
    sorghum: ['高粱米', 351, 10.4, 3.1, 74.7, '高粱'],
    cornmeal: ['玉米面', 352, 8.1, 3.3, 75.2, '玉米粉'],
    taro: ['芋头', 81, 2.2, 0.2, 18.1, '芋艿 香芋 荔浦芋头'],
    wholeNoodles: ['全麦面条', 348, 13.9, 2.9, 70, '全麦面 全麦挂面'],
    riceNoodles: ['干米线', 364, 6, 0.6, 80, '米线 干米粉 米粉'],
    flatNoodles: ['鲜河粉', 110, 1.8, 0.4, 25.1, '河粉 沙河粉'],
    udon: ['乌冬面', 127, 3.3, 0.4, 27.4, '鲜乌冬面 乌冬'],
    riceCake: ['年糕', 154, 3.3, 0.6, 34.7, '水磨年糕 年糕片'],
    roll: ['花卷', 214, 6.4, 1, 45.6, '葱花卷'],
    toast: ['吐司', 266, 8.9, 3.3, 49.4, '面包 白面包 白吐司 吐司面包'],
    wholeWrap: ['全麦饼', 290, 9, 7, 48, '全麦卷饼 全麦饼皮'],
  });
  addGroup('meat', '畜禽肉', {
    chicken: ['鸡胸肉', 120, 22.5, 2.6, 0, '鸡胸 鸡脯肉 鸡胸脯肉'],
    chickenLeg: ['去皮鸡腿肉', 121, 19.7, 4.1, 0, '鸡腿肉 鸡腿 鸡腿排'],
    beef: ['瘦牛肉', 137, 21, 5.6, 0, '牛肉 牛里脊 牛肉片'],
    pork: ['猪里脊肉', 143, 21, 6, 0, '里脊 里脊肉 猪里脊 瘦猪肉'],
    lamb: ['瘦羊肉', 118, 20.5, 3.9, 0, '羊肉 羊肉片'],
    wing: ['鸡翅', 203, 17.5, 14.4, 0, '鸡中翅 鸡翅中 翅中'],
    duck: ['鸭胸肉', 123, 19.9, 4.3, 0, '鸭肉 去皮鸭胸肉 鸭胸'],
    duckLeg: ['鸭腿肉', 178, 17.6, 12, 0, '鸭腿'],
    beefShank: ['牛腱肉', 137, 21.4, 5.3, 0, '牛腱 牛腱子 牛腱子肉'],
    beefBrisket: ['牛腩', 228, 18.6, 17, 0, '牛腩肉'],
    steak: ['牛排', 191, 21.4, 11.7, 0, '西冷牛排'],
    leanPork: ['猪瘦肉', 143, 20.3, 6.2, 1.5, '猪肉 猪肉丝 猪腿肉 猪肉片'],
    porkMince: ['猪肉末', 212, 18.1, 15.2, 0, '猪肉馅 肉末 肉馅'],
    ribs: ['猪排骨', 264, 18.3, 20.4, 0, '排骨 猪肋排 肋排'],
    poultry: ['鸡肉', 167, 19.3, 9.4, 1.3, '鸡块'],
    porkBelly: ['五花肉', 395, 13.2, 37, 2, '猪五花 猪五花肉'],
  });
  addGroup('seafood', '水产', {
    shrimp: ['虾仁', 85, 20, 0.5, 0.2, '虾 大虾 鲜虾 鲜虾仁 基围虾'],
    fish: ['鲈鱼', 100, 18, 3, 0],
    salmon: ['三文鱼', 208, 20.4, 13.4, 0, '三文鱼柳'],
    cod: ['鳕鱼', 82, 17.8, 0.7, 0, '鳕鱼柳'],
    squid: ['鱿鱼', 92, 15.6, 1.4, 3.1],
    hairtail: ['带鱼', 127, 17.7, 4.9, 3.1, '刀鱼 带鱼段'],
    crucian: ['鲫鱼', 108, 17.1, 2.7, 3.8],
    grassCarp: ['草鱼', 113, 16.6, 5.2, 0, '草鱼片'],
    carp: ['鲤鱼', 109, 17.6, 4.1, 0.5],
    croaker: ['黄花鱼', 99, 17.9, 3.2, 0.8, '黄鱼 大黄鱼 小黄鱼'],
    pomfret: ['鲳鱼', 140, 18.5, 7.3, 0],
    tilapia: ['罗非鱼', 96, 20.1, 1.7, 0, '非洲鲫鱼'],
    basa: ['巴沙鱼', 90, 15, 3.1, 0.5, '巴沙鱼柳 巴沙鱼片'],
    snakehead: ['黑鱼', 85, 18.5, 1.2, 0, '乌鱼 黑鱼片'],
    tuna: ['金枪鱼', 109, 24.4, 0.5, 0, '吞拿鱼 金枪鱼柳'],
    mackerel: ['鲭鱼', 205, 18.6, 13.9, 0, '青花鱼 鲐鱼'],
    scallop: ['扇贝肉', 88, 16.8, 0.8, 2.4, '扇贝 鲜贝'],
    clam: ['蛤蜊肉', 62, 10.1, 1.1, 2.8, '蛤蜊 花甲 花蛤'],
    oysterMeat: ['生蚝肉', 68, 7.1, 2.5, 4, '生蚝 牡蛎'],
    crab: ['蟹肉', 87, 18.1, 1.1, 0, '螃蟹 大闸蟹'],
    cuttlefish: ['墨鱼', 79, 16.2, 0.7, 0.8, '乌贼'],
  });
  addGroup('bean', '蛋与豆类', {
    egg: ['鸡蛋', 143, 12.6, 9.5, 0.7, '蛋 土鸡蛋 鲜鸡蛋'],
    tofu: ['北豆腐', 116, 12.2, 6.5, 2.5, '老豆腐 硬豆腐 豆腐'],
    beanCurd: ['豆腐干', 152, 16, 8, 4, '豆干 香干'],
    softTofu: ['嫩豆腐', 57, 6.2, 2.5, 2.4, '南豆腐'],
    tofuSkin: ['千张', 262, 24.5, 16, 5.5, '豆腐皮 百叶 豆皮'],
    edamame: ['毛豆仁', 131, 13, 5, 10.5, '毛豆'],
    duckEgg: ['鸭蛋', 180, 12.6, 13, 3.1, '鲜鸭蛋'],
    quailEgg: ['鹌鹑蛋', 158, 13, 11.1, 0.4, '鲜鹌鹑蛋'],
    eggWhite: ['鸡蛋清', 52, 10.9, 0.2, 0.7, '蛋清'],
    silkenTofu: ['内酯豆腐', 49, 5, 1.9, 2.9, '内脂豆腐'],
    frozenTofu: ['冻豆腐', 105, 10.5, 5.7, 2.8],
    yuba: ['腐竹', 461, 44.6, 21.7, 22.3, '干腐竹'],
    soybean: ['黄豆', 390, 35, 16, 34.2, '大豆 干黄豆'],
    blackSoybean: ['黑豆', 401, 36, 15.9, 33.6, '黑大豆'],
    chickpea: ['鹰嘴豆', 364, 19.3, 6, 60.7, '干鹰嘴豆'],
    redBean: ['红豆', 324, 20.2, 0.6, 63.4, '赤小豆 红小豆'],
    mungBean: ['绿豆', 329, 21.6, 0.8, 62, '干绿豆'],
  });
  addGroup('drink', '奶与豆浆', {
    milk: ['牛奶', 61, 3.2, 3.3, 4.8, '纯牛奶 鲜奶 鲜牛奶 全脂牛奶'],
    yogurt: ['原味酸奶', 63, 5.3, 1.6, 7, '酸奶 无糖酸奶'],
    soy: ['无糖豆浆', 33, 3, 1.8, 1.7, '豆浆'],
    skimMilk: ['脱脂牛奶', 34, 3.4, 0.1, 5, '脱脂奶 脱脂纯牛奶'],
    lowFatMilk: ['低脂牛奶', 46, 3.4, 1.5, 4.8, '低脂奶 低脂纯牛奶'],
    greekYogurt: ['希腊酸奶', 73, 10, 2, 3.9, '希腊式酸奶'],
    soyMilk: ['无糖豆奶', 38, 3.3, 2, 1.7, '豆奶'],
    oatMilk: ['燕麦奶', 48, 1, 1.5, 7.5, '燕麦饮'],
  });
  addGroup('leaf', '叶菜', {
    spinach: ['菠菜', 23, 2.9, 0.4, 3.6],
    cabbage: ['小白菜', 13, 1.5, 0.2, 2.2, '青菜 小青菜'],
    lettuce: ['生菜', 15, 1.4, 0.2, 2.9],
    napa: ['大白菜', 16, 1.2, 0.2, 3.2, '白菜'],
    kale: ['卷心菜', 25, 1.3, 0.1, 5.8, '包菜 圆白菜 卷心白'],
    bokChoy: ['油菜', 23, 1.8, 0.5, 3.8, '上海青 小油菜'],
    romaine: ['油麦菜', 15, 1.4, 0.4, 2.1, '莜麦菜'],
    babyCabbage: ['娃娃菜', 13, 1.2, 0.2, 2.4],
    waterSpinach: ['空心菜', 19, 2.6, 0.2, 3.1, '蕹菜 通菜'],
    chrysanthemum: ['茼蒿', 24, 1.9, 0.3, 4.3, '蓬蒿'],
    gaiLan: ['芥蓝', 26, 2.8, 0.4, 4.6, '芥兰'],
    choySum: ['菜心', 19, 2.2, 0.3, 3, '广东菜心'],
    purpleCabbage: ['紫甘蓝', 31, 1.4, 0.2, 7.4, '紫包菜 红甘蓝'],
    curlyKale: ['羽衣甘蓝', 35, 2.9, 1.5, 4.4],
    chive: ['韭菜', 26, 2.4, 0.4, 4.6],
    amaranth: ['苋菜', 25, 2.8, 0.3, 4.2, '红苋菜'],
    shepherdsPurse: ['荠菜', 31, 2.9, 0.4, 4.7],
    peaShoot: ['豌豆苗', 34, 4, 0.8, 4.6, '豆苗 豌豆尖'],
    sweetPotatoLeaf: ['红薯叶', 35, 2.7, 0.4, 6.4, '番薯叶 地瓜叶'],
  });
  addGroup('veg', '瓜果根茎', {
    tomato: ['番茄', 18, 0.9, 0.2, 3.9, '西红柿'],
    carrot: ['胡萝卜', 41, 0.9, 0.2, 9.6],
    broccoli: ['西兰花', 34, 2.8, 0.4, 6.6, '西蓝花'],
    pepper: ['彩椒', 31, 1, 0.3, 6, '甜椒'],
    cucumber: ['黄瓜', 15, 0.7, 0.1, 3.6],
    cauliflower: ['花菜', 25, 1.9, 0.3, 5, '菜花 花椰菜'],
    celery: ['芹菜', 16, 0.7, 0.2, 3],
    greenPepper: ['青椒', 22, 1, 0.2, 5.4],
    onion: ['洋葱', 40, 1.1, 0.1, 9.3],
    eggplant: ['茄子', 25, 1, 0.2, 5.9],
    zucchini: ['西葫芦', 17, 1.2, 0.3, 3.1],
    pumpkin: ['南瓜', 26, 1, 0.1, 6.5],
    winterMelon: ['冬瓜', 13, 0.4, 0.2, 3],
    radish: ['白萝卜', 18, 0.6, 0.1, 4.1, '萝卜'],
    asparagus: ['芦笋', 20, 2.2, 0.1, 3.9],
    greenBean: ['四季豆', 31, 1.8, 0.2, 7],
    lotusRoot: ['莲藕', 74, 2.6, 0.1, 17.2, '藕 藕片 鲜藕'],
    bambooShoot: ['竹笋', 27, 2.6, 0.3, 5.2, '笋 春笋 冬笋'],
    celtuce: ['莴笋', 15, 1, 0.1, 2.8, '莴苣 青笋'],
    loofah: ['丝瓜', 20, 1, 0.2, 4.2],
    bitterMelon: ['苦瓜', 19, 1, 0.1, 4.9, '凉瓜'],
    okra: ['秋葵', 33, 1.9, 0.2, 7.5, '黄秋葵'],
    snowPea: ['荷兰豆', 42, 2.8, 0.2, 7.6],
    longBean: ['豇豆', 34, 2.5, 0.2, 6.7, '长豆角 豆角'],
    peas: ['豌豆', 81, 5.4, 0.4, 14.5, '青豆 豌豆粒'],
    mungSprout: ['绿豆芽', 18, 2.1, 0.1, 2.9, '豆芽'],
    soySprout: ['黄豆芽', 44, 4.5, 1.6, 4.5],
    garlicScape: ['蒜薹', 66, 2, 0.1, 15.4, '蒜苔 蒜台'],
    garlicShoot: ['蒜苗', 37, 2.1, 0.4, 7.4, '青蒜'],
    waterBamboo: ['茭白', 26, 1.2, 0.2, 5.9],
    cherryTomato: ['圣女果', 18, 0.9, 0.2, 3.9, '樱桃番茄 小番茄'],
    babyCorn: ['玉米笋', 31, 2.3, 0.3, 6, '玉米尖'],
    waterChestnut: ['荸荠', 61, 1.2, 0.2, 14.2, '马蹄'],
    kelp: ['鲜海带', 17, 1.2, 0.1, 3.4, '海带 海带丝 海带结'],
  });
  addGroup('fungi', '菌菇', {
    mushroom: ['鲜香菇', 34, 2.2, 0.5, 6.8, '香菇'],
    enoki: ['金针菇', 32, 2.4, 0.4, 6],
    oyster: ['杏鲍菇', 35, 1.3, 0.1, 8.3],
    oysterMushroom: ['平菇', 33, 3.3, 0.4, 6.1, '秀珍菇'],
    buttonMushroom: ['口蘑', 22, 3.1, 0.3, 3.3, '白蘑菇 双孢菇 蘑菇'],
    shimeji: ['蟹味菇', 27, 2.7, 0.3, 5.1, '真姬菇 海鲜菇'],
    whiteShimeji: ['白玉菇', 26, 2.7, 0.3, 4.7],
    woodEar: ['鲜木耳', 27, 1.5, 0.2, 6, '木耳 黑木耳 泡发木耳'],
    snowFungus: ['鲜银耳', 20, 0.9, 0.2, 4.6, '银耳 泡发银耳'],
  });
  addGroup('fruit', '水果', {
    apple: ['苹果', 52, 0.3, 0.2, 14],
    banana: ['香蕉', 89, 1.1, 0.3, 23],
    orange: ['橙子', 47, 0.9, 0.1, 12, '橙 脐橙'],
    pear: ['梨', 51, 0.3, 0.1, 13],
    kiwi: ['猕猴桃', 61, 1.1, 0.5, 15, '奇异果'],
    blueberry: ['蓝莓', 57, 0.7, 0.3, 14.5],
    strawberry: ['草莓', 32, 0.7, 0.3, 7.7],
    grape: ['葡萄', 69, 0.7, 0.2, 18, '提子'],
    peach: ['桃子', 39, 0.9, 0.3, 9.5, '桃 水蜜桃'],
    mango: ['芒果', 60, 0.8, 0.4, 15],
    tangerine: ['橘子', 53, 0.8, 0.3, 13.3, '桔子 蜜橘 砂糖橘 沙糖橘'],
    pomelo: ['柚子', 38, 0.8, 0, 9.6, '蜜柚 红心柚'],
    watermelon: ['西瓜', 30, 0.6, 0.2, 7.6],
    cantaloupe: ['哈密瓜', 34, 0.8, 0.2, 8.2],
    honeydew: ['甜瓜', 36, 0.5, 0.1, 9.1, '香瓜'],
    pineapple: ['菠萝', 50, 0.5, 0.1, 13.1, '凤梨'],
    cherry: ['樱桃', 63, 1.1, 0.2, 16, '车厘子'],
    lychee: ['荔枝', 66, 0.8, 0.4, 16.5],
    longan: ['龙眼', 60, 1.3, 0.1, 15, '鲜桂圆'],
    dragonFruit: ['火龙果', 55, 1.1, 0.2, 13, '红心火龙果 白心火龙果'],
    papaya: ['木瓜', 43, 0.5, 0.3, 10.8, '番木瓜'],
    avocado: ['牛油果', 160, 2, 14.7, 8.5, '鳄梨'],
    pomegranate: ['石榴', 83, 1.7, 1.2, 18.7],
    persimmon: ['柿子', 70, 0.6, 0.2, 18.6],
    plum: ['李子', 46, 0.7, 0.3, 11.4, '西梅 鲜西梅'],
    apricot: ['杏子', 48, 1.4, 0.4, 11.1, '鲜杏'],
    raspberry: ['树莓', 52, 1.2, 0.7, 11.9, '覆盆子'],
    waxberry: ['杨梅', 30, 0.8, 0.2, 6.7],
    loquat: ['枇杷', 47, 0.4, 0.2, 12.1],
    mulberry: ['桑葚', 43, 1.4, 0.4, 9.8, '桑椹'],
    fig: ['无花果', 74, 0.8, 0.3, 19.2, '鲜无花果'],
    guava: ['番石榴', 68, 2.6, 1, 14.3, '芭乐'],
  });
  addGroup('nut', '坚果与种子', {
    walnut: ['核桃仁', 654, 15, 65, 14, '核桃'],
    almond: ['巴旦木', 579, 21, 50, 22, '扁桃仁'],
    peanut: ['花生仁', 567, 25.8, 49.2, 16, '花生 花生米'],
    cashew: ['腰果', 553, 18, 44, 30],
    pistachio: ['开心果', 560, 20.2, 45.3, 27.2, '开心果仁'],
    hazelnut: ['榛子', 628, 15, 60.8, 16.7, '榛子仁'],
    pineNut: ['松子', 673, 13.7, 68.4, 13.1, '松子仁'],
    macadamia: ['夏威夷果', 718, 7.9, 75.8, 13.8, '澳洲坚果'],
    sunflowerSeed: ['葵花籽', 584, 20.8, 51.5, 20, '瓜子 葵花籽仁'],
    pumpkinSeed: ['南瓜籽', 559, 30.2, 49.1, 10.7, '南瓜子 南瓜子仁'],
    pecan: ['碧根果', 691, 9.2, 72, 13.9, '美国山核桃'],
    sesame: ['黑芝麻', 573, 17.7, 49.7, 23.5, '芝麻'],
  });
  addGroup('oil', '油脂', {
    oil: ['食用油', 900, 0, 100, 0, '橄榄油 菜籽油 花生油 玉米油 葵花籽油 大豆油 芝麻油 香油'],
  });

  const foodKey = name => name.replace(/\s/g, '').toLowerCase();

  // 自定义食材只属于该周设置。复用参考食材的分类和营养，独立匹配库存和喜好。
  function catalog(customFoods = []) {
    if (!Array.isArray(customFoods) || customFoods.length > 100) throw new Error('自定义食材最多 100 种');
    if (!customFoods.length) return builtIn;
    const table = { ...foods }, names = new Map(foodNames);
    const groups = foodGroups.map(g => ({ ...g, ids: [...g.ids] }));
    const entries = customFoods.map(entry => {
      const { id, baseId } = entry || {};
      const name = text(entry?.name, 14, '食材名称');
      if (typeof id !== 'string' || !/^custom_[a-zA-Z0-9_-]{1,40}$/.test(id) || Object.hasOwn(table, id)) {
        throw new Error('自定义食材编号无效或重复');
      }
      if (typeof baseId !== 'string' || !Object.hasOwn(foods, baseId)) throw new Error('请选择相似的内置食材');
      const key = foodKey(name);
      if (names.has(key)) throw new Error('已有同名食材或别名，请直接搜索「' + table[names.get(key)].name + '」');
      table[id] = { ...foods[baseId], name, baseId };
      names.set(key, id);
      groups.find(g => g.ids.includes(baseId)).ids.push(id);
      return { id, name, baseId };
    });
    return makeCatalog(table, groups, names, entries);
  }

  function makeCatalog(foods, foodGroups, foodNames, customFoods) {
    function foodChoices(diet, search = '') {
      const query = foodKey(search);
      const matches = new Set();
      for (const [name, id] of foodNames) if (name.includes(query)) matches.add(id);
      return foodGroups.filter(g => diet !== 'vegetarian' || !['meat', 'seafood'].includes(g.key))
        .flatMap(g => g.ids).filter(id => matches.has(id));
    }

    // 库存只按完整品名匹配，避免把「番茄酱」等误认成生鲜。到期当天仍计入。
    function stockFoodId(item, date) {
      if (!(item.quantity > 0) || item.deleted_at || (item.expires_at && item.expires_at < date)) return;
      const full = foodKey(item.name);
      const name = full.replace(/\d+(\.\d+)?(kg|g|克|千克|斤|毫升|ml)$/, '');
      return foodNames.get(full) || foodNames.get(name) || foodNames.get(name.replace(/^(冷冻|冷藏|新鲜|冰鲜|冻)/, ''));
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

    return { foods, foodGroups, customFoods, foodChoices, stockFoods, stockLinks, nutrients };
  }
  const builtIn = makeCatalog(foods, foodGroups, foodNames, []);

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
  function scaledMeal([name, recipe], kcal, { foods, nutrients }) {
    const base = Object.entries(recipe).map(([id, g]) => portion(id, g));
    const total = nutrients(base).kcal;
    const egg = base.find(f => (foods[f.id].baseId || f.id) === 'egg');
    const eggGrams = egg ? Math.max(1, Math.round(egg.grams * kcal / total / 50)) * 50 : 0;
    const scale = egg ? (kcal - eggGrams * foods.egg.kcal / 100) / (total - egg.grams * foods.egg.kcal / 100) : kcal / total;
    return { name, done: false, foods: base.map(f => portion(f.id, f === egg ? eggGrams : f.grams * scale)) };
  }

  // 先扣除蔬菜和油，再按主食与肉/豆制品各自每千卡的蛋白质配平。保留主食和配菜的基本份量。
  function mainMeal([name, staple, source, green, veg], kcal, protein, fat, oilId, { foods, nutrients }) {
    const sides = veg ? [portion(green, 140), portion(veg, 100)] : [portion(green, 200)];
    const other = nutrients(sides);
    const grain = foods[staple], main = foods[source];
    const grainRatio = grain.protein / grain.kcal, mainRatio = main.protein / main.kcal;
    const remaining = kcal - other.kcal;
    // 先估算油量，再扣除油的热量配平。肉或豆制品至少 40 克，主食保留至少四分之一。
    function sourceShare(available) {
      const share = mainRatio <= grainRatio ? main.kcal * 0.4 :
        (protein - other.protein - available * grainRatio) / (mainRatio - grainRatio);
      if ((main.baseId || source) === 'egg') return main.kcal * (share > main.kcal * 0.75 ? 1 : 0.5);
      return Math.min(available * 0.75, main.kcal * 3.5, Math.max(main.kcal * 0.4, share));
    }
    const base = sourceShare(remaining);
    const baseFat = base * main.fat / main.kcal + (remaining - base) * grain.fat / grain.kcal;
    const oil = oilId ? portion(oilId, Math.min(20, Math.max(3, fat - other.fat - baseFat))) : null;
    const available = remaining - (oil?.grams || 0) * 9;
    const sourceKcal = sourceShare(available), grainKcal = available - sourceKcal;
    return { name, done: false, foods: [
      portion(staple, grainKcal * 100 / grain.kcal), portion(source, sourceKcal * 100 / main.kcal), ...sides, ...(oil ? [oil] : []),
    ] };
  }

  const stapleNames = {
    rice: '米饭', brownRice: '糙米饭', millet: '小米粥', quinoa: '藜麦饭', oats: '燕麦粥',
    corn: '玉米', noodles: '面条', sweetPotato: '蒸红薯', purplePotato: '蒸紫薯', yam: '蒸山药',
    blackRice: '黑米饭', glutinousRice: '糯米饭', redRice: '红米饭', buckwheat: '荞麦饭', barley: '薏米饭',
    sorghum: '高粱饭', cornmeal: '玉米粥', taro: '蒸芋头', riceNoodles: '米线', flatNoodles: '河粉',
  };
  const pick = (list, i) => list.length ? list[i % list.length] : undefined;
  const morningGrains = ['oats', 'bread', 'sweetPotato', 'corn', 'bun', 'millet', 'purplePotato', 'yam', 'roll', 'taro', 'toast', 'cornmeal'];

  // 先应用硬性限制。每一类食材单独选，某一类缺货时仍可用其他类别的库存。
  function mealChoices(settings, stock, mealDate, { foods, foodGroups, foodChoices }) {
    const { diet, stockMode, onlyLiked, likedFoods = [], excludedFoods = [] } = settings;
    const dishFood = id => stapleNames[id] || foods[id].name;
    const reference = id => foods[id].baseId || id;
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
    const grain = group('grain'), veg = [...group('veg'), ...group('leaf'), ...group('fungi')];
    const source = [...group('meat'), ...group('seafood'), ...group('bean')];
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
    const staples = prefer(best(grain, ['rice', 'noodles', 'brownRice']), id => !['oats', 'bread', 'toast'].includes(reference(id)));
    const proteins = prefer(best(source, [...new Set(mains.map(m => m[2]))]), id => reference(id) !== 'egg');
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
    const eggs = best(group('bean').filter(id => reference(id) === 'egg'));
    const morning = prefer(best(grain, morningGrains), id => morningGrains.includes(reference(id)));
    const grainAt = i => pick(morning.length ? morning : grain, i);
    const suitable = recipes => recipes.filter(([, recipe]) => Object.keys(recipe).every(id => allowed.has(id)));
    const breakfastPool = suitable(breakfasts), snackPool = suitable(snacks);
    function breakfast(i) {
      if (breakfastPool.length && !priority([...grain, ...drinks, ...fruits, ...nuts, ...group('bean')])) return pick(breakfastPool, i);
      const g = grainAt(i), d = pick(drinks, i), egg = pick(eggs, i);
      const recipe = { [g]: Math.round(26000 / foods[g].kcal) };
      if (d) recipe[d] = 200;
      if (egg && (scores(egg) || !d)) recipe[egg] = 50;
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
    return { breakfast, snack, main, oilId: best(group('oil'))[0] };
  }

  function dayMeals(settings, offset, stock = new Set(), mealDate, table = catalog(settings.customFoods)) {
    const { kcal, protein, fat } = targets(settings);
    const choices = mealChoices(settings, stock, mealDate, table);
    const breakfast = scaledMeal(choices.breakfast(offset), kcal * 0.25, table);
    const snack = scaledMeal(choices.snack(offset), kcal * 0.1, table);
    const other = table.nutrients([...breakfast.foods, ...snack.foods]);
    const main = (dish, ratio) => mainMeal(dish, (kcal - other.kcal) * ratio,
      (protein - other.protein) * ratio, (fat - other.fat) * ratio, choices.oilId, table);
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
    const table = catalog(settings.customFoods);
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
      const stock = table.stockFoods(items, date > today ? date : today);
      return { meals: dayMeals(settings, fixed ? 0 : i + Math.abs(rotation), stock, date, table), workout };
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

  function cleanMeal(meal, foods) {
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
  function cleanPreferences(settings, { foods, customFoods }) {
    const result = {};
    if (customFoods.length) result.customFoods = customFoods;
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
    const table = catalog(plan.settings.customFoods);
    const days = plan.days.map(day => {
      if (!Array.isArray(day?.meals) || day.meals.length !== 4) throw new Error('每天需包含三餐及加餐');
      return { meals: day.meals.map(meal => cleanMeal(meal, table.foods)), workout: cleanWorkout(day.workout) };
    });
    return { settings: { goal, kcal, protein, diet, equipment, sessions, ...cleanPreferences(plan.settings, table) }, days };
  }

  const api = { goals, targets, estimate, ...builtIn, catalog, dayMeals, setMeal, workouts, buildWeek, cleanPlan };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Fitness = api;
})(typeof window === 'undefined' ? globalThis : window);
