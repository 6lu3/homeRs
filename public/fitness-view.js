'use strict';
window.FitnessView = { create: createFitnessView };

function createFitnessView(view, helpers) {
  const { api, postJson, askConfirm, toast, esc, ICO, todayStr, mondayOf, mdLabel, addDaysStr, openMenu } = helpers;
  const $ = selector => view.querySelector(selector);
  const content = $('#fit-content'), member = $('#fit-member'), editor = $('#fit-editor');
  const picker = $('#fit-picker'), customDialog = $('#fit-custom-dialog');
  const weightNote = '谷物、干豆和腐竹按干重，鲜面按鲜重，木耳和银耳按鲜重或泡发后称重，肉菜按生重。';
  const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
  const meals = ['早餐', '午餐', '晚餐', '加餐'];
  const endpoint = '/api/fitness/week';
  let seq = 0, busy = false, week, start, index, editing;
  let items, preferences, draft, picking, planCatalog;
  const stockModes = { prefer: '优先用库存', only: '只用库存', ignore: '不限库存' };
  const pickLabels = { likedFoods: '喜欢', excludedFoods: '不吃' };
  const readStock = () => api('/api/items', { cache: 'no-store' }).catch(() => null);
  const stockOn = (date, catalog = planCatalog) => catalog.stockFoods(items || [], date > todayStr() ? date : todayStr());
  const selectedDate = () => addDaysStr(start, index);
  const key = () => ({ start, member: Number(member.value), version: week.version });
  const options = (items, current) => Object.entries(items).map(([value, label]) =>
    `<option value="${esc(value)}"${String(current) === value ? ' selected' : ''}>${esc(label)}</option>`).join('');
  const button = (action, label, cls = 'btn small') => `<button type="button" class="${cls}" data-fit="${action}">${label}</button>`;
  const notice = '<p class="fit-note">仅供一般成年人参考。请核对过敏原，孕哺期、有慢性病或运动损伤时请先咨询专业人士。</p>';

  function leave() {
    seq++;
    if (editor.open) editor.close();
    if (customDialog.open) customDialog.close();
    if (picker.open) picker.close();
    $('#fit-custom').reset();
    planCatalog = null;
    items = preferences = draft = null;
    $('#fit-pick-list').replaceChildren();
    week = editing = null;
    content.replaceChildren();
    $('#fit-fields').replaceChildren();
    member.replaceChildren();
    setBusy(false);
  }

  function setBusy(value) {
    busy = value;
    member.disabled = busy || !member.value;
    $('.fit-nav').inert = busy || !member.value;
    content.inert = busy;
    $('#fit-edit').inert = busy;
    view.setAttribute('aria-busy', String(busy));
  }

  function loadError(err) {
    content.innerHTML = `<div class="fit-card"><p role="alert">${esc(err.message)}</p>${button('retry', '重新加载')}</div>`;
  }

  async function enter() {
    const id = ++seq;
    view.scrollTop = 0;
    content.textContent = '正在读取家庭成员…';
    setBusy(true);
    try {
      const members = await api('/api/study/members');
      if (id !== seq) return;
      if (!members.length) throw new Error('暂无可用的家庭成员');
      let last;
      try { last = localStorage.getItem('fitness-member'); } catch {}
      member.innerHTML = options(Object.fromEntries(members.map(m => [m.id, m.name])), last);
      load(todayStr());
    } catch (err) {
      if (id === seq) { setBusy(false); loadError(err); }
    }
  }

  async function load(date) {
    const id = ++seq;
    week = null;
    start = mondayOf(date);
    index = weekdays.findIndex((_, i) => addDaysStr(start, i) === date);
    $('#fit-range').textContent = `${start.slice(0, 4)}年 ${mdLabel(start)} – ${mdLabel(addDaysStr(start, 6))}`;
    view.scrollTop = 0;
    content.textContent = '正在读取本周计划…';
    setBusy(true);
    try {
      const [result, inventory] = await Promise.all([api(`${endpoint}?member=${member.value}&start=${start}`), readStock()]);
      if (id !== seq) return;
      week = result;
      items = inventory;
      render();
    } catch (err) {
      if (id === seq) loadError(err);
    } finally {
      if (id === seq) setBusy(false);
    }
  }

  member.addEventListener('change', () => {
    try { localStorage.setItem('fitness-member', member.value); } catch {}
    load(selectedDate());
  });

  // 编辑在副本上完成，保存成功后才替换当前周。离开页面后丢弃迟到的响应。
  async function save(plan, message) {
    const id = seq;
    const payload = { ...key(), plan: Fitness.cleanPlan(plan) };
    setBusy(true);
    try {
      const saved = await postJson(endpoint, payload, 'PUT');
      if (id !== seq) return;
      week = saved;
      if (editor.open) editor.close();
      editing = null;
      render();
      if (message) toast(message);
    } finally {
      if (id === seq) setBusy(false);
    }
  }

  function showError(err, area) {
    if (view.classList.contains('hidden')) return;
    if (err.status === 409) {
      if (editor.open) editor.close();
      load(selectedDate());
      toast('计划已在其他页面修改，正在重新读取。请再操作一次。', 4000);
    } else if (area) {
      area.textContent = err.message;
      area.scrollIntoView({ block: 'nearest' });
    } else toast(err.message, 3500);
  }

  function render() {
    if (!week.plan) setup();
    else renderDay();
  }

  // 身体数据只在表单中参与估算，直接填写目标时无需提供。
  function setup() {
    const saved = week.plan?.settings || week.settings;
    const initial = saved || { goal: 'maintain', diet: 'mixed', sessions: 3, equipment: 'home' };
    preferences = {
      catalog: Fitness.catalog(initial.customFoods),
      likedFoods: new Set(initial.likedFoods), excludedFoods: new Set(initial.excludedFoods),
    };
    const choice = (name, values, selected) => `<div class="fit-choice">${Object.entries(values).map(([k, label]) =>
      `<label><input type="radio" name="${name}" value="${k}" ${selected === k ? 'checked' : ''}><span>${label}</span></label>`).join('')}</div>`;
    const number = (name, label, min, max, step, value = '', placeholder = '') =>
      `<label>${label}<input name="${name}" type="number" inputmode="${step === 1 ? 'numeric' : 'decimal'}" min="${min}" max="${max}"
        step="${step}" value="${value}" placeholder="${placeholder}" ${name === 'protein' ? '' : 'required'}></label>`;
    content.innerHTML = `<form id="fit-form" class="fit-grid" autocomplete="off">
      <div>
      <section class="fit-card">
        <h3>${ICO('activity')}每日目标</h3>
        ${choice('goal', Fitness.goals, initial.goal)}
        ${choice('mode', { auto: '根据身体数据估算', manual: '直接填写目标' }, saved ? 'manual' : 'auto')}
        <fieldset id="fit-auto">
          <div class="fit-pair">
            <label>性别（公式用）<select name="sex" required><option value="">请选择</option><option value="F">女</option><option value="M">男</option></select></label>
            ${number('age', '年龄（岁）', 18, 100, 1, '', '18–100')}
            ${number('height', '身高（厘米）', 120, 230, 0.1)}
            ${number('weight', '体重（千克）', 35, 250, 0.1)}
          </div>
          <label>平时活动量<select name="activity">${options({
            1: '久坐，很少锻炼', 2: '轻度，每周锻炼 1–3 天', 3: '中等，每周锻炼 3–5 天',
            4: '较高，每周锻炼 6–7 天', 5: '极高，重体力工作并训练',
          }, 2)}</select></label>
          <p class="fit-note">身体数据仅在本页计算，离开后清除。</p>
        </fieldset>
        <fieldset id="fit-manual">
          <div class="fit-pair">
            ${number('kcal', '热量（千卡/天）', 1400, 4000, 1, saved?.kcal, '1400–4000')}
            ${number('protein', '蛋白质（克/天）', 30, 250, 1, saved?.protein, '可选，默认占 20%')}
          </div>
          <p class="fit-note">${saved ? '已带入之前的目标。' : ''}请填写最终目标，切换目标类型不会再加减热量。</p>
        </fieldset>
        <div id="fit-estimate" aria-live="polite"></div>
      </section>
        <section class="fit-card fit-sessions">
          <h3>${ICO('dumbbell')}训练安排</h3>
          <div class="fit-pair">
            <label>锻炼频率<select name="sessions">${options({ 1: '每周 1 次', 2: '每周 2 次', 3: '每周 3 次', 4: '每周 4 次', 5: '每周 5 次' }, initial.sessions)}</select></label>
            <label>可用器材<select name="equipment">${options({ home: '徒手', dumbbell: '有哑铃' }, initial.equipment)}</select></label>
          </div>
        </section>
      </div>
      <div>
        <section class="fit-card">
          <h3>${ICO('utensils')}本周吃什么</h3>
          <label>饮食偏好<select name="diet">${options({ mixed: '荤素搭配', vegetarian: '蛋奶素' }, initial.diet)}</select></label>
          <fieldset>
            <legend>菜单安排</legend>
            ${choice('mealMode', { rotate: '每天轮换', fixed: '每天固定' }, initial.mealMode || 'rotate')}
          </fieldset>
          <fieldset>
            <legend>库存搭配</legend>
            ${choice('stockMode', stockModes, initial.stockMode || 'prefer')}
          </fieldset>
          <div class="fit-stock" id="fit-stock" aria-live="polite"></div>
          <div class="fit-line fit-pick-label"><b>食材喜好</b>${button('pick-foods', '选择食材 ' + ICO('chevron-right'), 'btn small')}</div>
          <div id="fit-preferences"></div>
          <label class="fit-check"><input name="onlyLiked" type="checkbox" ${initial.onlyLiked ? 'checked' : ''}>只用喜欢的食材</label>
          <p class="fit-note" id="fit-rules"></p>
          <p class="fit-note">喜好和自定义食材在生成计划时保存。持有家庭密码的成员均可查看、修改。</p>
          <p class="err" role="alert" id="fit-form-error"></p>
          <div class="fit-actions">
            ${week.plan ? button('cancel-setup', '取消', 'btn') : ''}
            <button type="submit" class="btn primary">${week.plan ? '重新生成' : '生成并保存一周计划'}</button>
          </div>
          ${week.plan ? button('delete', '删除这周计划', 'fit-text fit-danger') : ''}
        </section>
        ${notice}
      </div>
    </form>`;
    const form = $('#fit-form');
    form.addEventListener('input', updateEstimate);
    form.addEventListener('change', e => {
      if (['stockMode', 'mealMode', 'diet', 'onlyLiked'].includes(e.target.name)) updatePreferences();
    });
    form.addEventListener('submit', generate);
    updatePreferences();
    updateEstimate();
    view.scrollTop = 0;
  }

  function setupStock(catalog) {
    const fields = $('#fit-form').elements;
    return stockOn(fields.mealMode.value === 'fixed' ? addDaysStr(start, 6) : start, catalog);
  }

  function updatePreferences() {
    const fields = $('#fit-form').elements;
    const { catalog } = preferences;
    const stock = setupStock(catalog), choices = catalog.foodChoices(fields.diet.value);
    const available = choices.filter(id => stock.has(id));
    const fixed = fields.mealMode.value === 'fixed';
    const summary = ids => ids.slice(0, 6).map(id => esc(catalog.foods[id].name)).join('、') + (ids.length > 6 ? '等' : '');
    $('#fit-stock').innerHTML = !items ? '库存读取失败，生成时将重试。'
      : `<b>${fixed ? '整周可用' : '在库食材'} · ${available.length} 种</b>
        <div>${available.length ? summary(available) : '暂无匹配食材，可按喜好生成。'}</div>
        <small>按名称和到期日匹配，不核算余量，不扣库存。</small>`;
    $('#fit-preferences').innerHTML = Object.entries(pickLabels).map(([key, label]) => {
      const ids = [...preferences[key]].filter(id => choices.includes(id));
      return `<div><b>${label} ${ids.length}</b><span>${summary(ids) || (key === 'likedFoods' ? '不限食材' : '暂无忌口')}</span></div>`;
    }).join('');
    const rules = [fixed ? '七天重复同一套三餐和加餐。' : '按可选食材轮换三餐和加餐。'];
    if (fields.stockMode.value === 'prefer') rules.push('库存缺少的类别会用其他食材补齐。');
    if (fields.onlyLiked.checked || fields.stockMode.value === 'only') rules.push('至少需有主食、蛋白质来源和蔬菜各一种。');
    else rules.push('优先搭配喜欢的食材，排除不吃的食材。');
    $('#fit-rules').textContent = rules.join('');
    $('#fit-form-error').textContent = '';
  }

  // 食材按类展示，自定义项单列，并保留它们在配餐时使用的分类。
  function displayGroups(catalog, diet) {
    const allowed = new Set(catalog.foodChoices(diet));
    const groups = Fitness.foodGroups.map(g => ({ ...g, ids: g.ids.filter(id => allowed.has(id)) }));
    const custom = catalog.customFoods.map(f => f.id).filter(id => allowed.has(id));
    if (custom.length) groups.unshift({ key: 'custom', name: '自定义', ids: custom });
    return groups.filter(g => g.ids.length);
  }

  function foodOptions(catalog, current, diet) {
    return displayGroups(catalog, diet).map(group => {
      const names = Object.fromEntries(group.ids.map(id => [id, catalog.foods[id].name]));
      return `<optgroup label="${group.name}">${options(names, current)}</optgroup>`;
    }).join('');
  }

  // 弹窗内用独立副本，取消后原选择和表单都保持不变。增删自定义项时重建食材表。
  function openPicker() {
    draft = {
      catalog: preferences.catalog,
      likedFoods: new Set(preferences.likedFoods), excludedFoods: new Set(preferences.excludedFoods),
    };
    picking = 'likedFoods';
    $('#fit-in-stock').disabled = !items;
    resetPicker();
    picker.showModal();
  }

  function updateCategories(current = '') {
    const groups = displayGroups(draft.catalog, $('#fit-form').elements.diet.value);
    const labels = Object.fromEntries(groups.map(g => [g.key, g.name]));
    $('#fit-category').innerHTML = options({ '': '全部分类', ...labels }, current);
  }

  function resetPicker() {
    updateCategories();
    $('#fit-search').value = '';
    $('#fit-in-stock').checked = $('#fit-selected').checked = false;
    renderPicker(true);
  }

  function renderPicker(resetScroll = false) {
    const diet = $('#fit-form').elements.diet.value;
    const { catalog } = draft;
    const stock = setupStock(catalog), choices = catalog.foodChoices(diet);
    const matches = new Set(catalog.foodChoices(diet, $('#fit-search').value));
    const category = $('#fit-category').value;
    const categoryIds = category === 'custom' ? catalog.customFoods.map(f => f.id) : catalog.foodGroups.find(g => g.key === category)?.ids;
    const inStock = $('#fit-in-stock').checked, selected = $('#fit-selected').checked;
    for (const tab of picker.querySelectorAll('[data-pick]')) {
      const key = tab.dataset.pick;
      tab.setAttribute('aria-pressed', String(key === picking));
      tab.textContent = pickLabels[key] + ' ' + choices.filter(id => draft[key].has(id)).length;
    }
    $('#fit-pick-clear').textContent = category || inStock || $('#fit-search').value.trim() ? '清空所示' : '清空' + pickLabels[picking];
    const list = $('#fit-pick-list');
    const focused = document.activeElement?.dataset.food;
    let count = 0;
    list.innerHTML = displayGroups(catalog, diet).map(group => {
      const ids = group.ids.filter(id => matches.has(id) && (!categoryIds || categoryIds.includes(id))
        && (!inStock || stock.has(id)) && (!selected || draft[picking].has(id)));
      if (!ids.length) return '';
      count += ids.length;
      const custom = group.key === 'custom';
      return `<section><h4>${group.name} · ${ids.length}</h4><div class="fit-pick-grid${custom ? ' fit-custom-grid' : ''}">${ids.map(id => {
        const kind = draft.likedFoods.has(id) ? 'likedFoods' : draft.excludedFoods.has(id) ? 'excludedFoods' : '';
        const mark = kind ? pickLabels[kind] : '';
        const { name, baseId } = catalog.foods[id];
        const label = esc(name);
        const estimate = custom ? '按' + Fitness.foods[baseId].name + '估算' : '';
        const tile = `<button type="button" data-food="${id}" data-kind="${kind}" aria-pressed="${kind === picking}"
          aria-label="${label}${mark ? '，' + mark : ''}${stock.has(id) ? '，有库存' : ''}${estimate ? '，' + estimate : ''}">
          ${label}<small>${mark}${stock.has(id) ? '<span>有货</span>' : ''}</small>${estimate ? '<small>' + estimate + '</small>' : ''}</button>`;
        return custom ? `<div class="fit-line">${tile}<button type="button" class="fit-text" data-delete-food="${id}"
          aria-label="删除自定义食材${label}">删除</button></div>` : tile;
      }).join('')}</div></section>`;
    }).join('') || '<p class="fit-note">没有匹配的食材，请换个关键词或检查筛选条件。</p>';
    $('#fit-pick-clear').disabled = !list.querySelector('[aria-pressed=true]');
    $('#fit-pick-count').textContent = `显示 ${count} / ${choices.length} 种`;
    if (resetScroll) list.scrollTop = 0;
    if (focused) list.querySelector(`[data-food="${focused}"]`)?.focus({ preventScroll: true });
  }

  function openCustomFood() {
    $('#fit-custom').reset();
    $('#fit-custom-error').textContent = '';
    const diet = $('#fit-form').elements.diet.value;
    $('#fit-custom-name').value = $('#fit-search').value.trim().slice(0, 14);
    $('#fit-custom-base').innerHTML = '<option value="">请选择参考食材</option>' + foodOptions(Fitness.catalog(), null, diet);
    showReference();
    customDialog.showModal();
  }

  function showReference() {
    const base = Fitness.foods[$('#fit-custom-base').value];
    const info = base ? `每 100 克按${base.name}估算，约 ${base.kcal} 千卡，蛋白质 ${base.protein} 克、碳水 ${base.carbs} 克、脂肪 ${base.fat} 克。` :
      '配餐分类和营养值按参考食材估算，库存按新名称匹配。';
    $('#fit-custom-estimate').textContent = info + '添加后标为「' + pickLabels[picking] + '」，生成计划时保存。';
  }
  $('#fit-custom-name').addEventListener('input', () => { $('#fit-custom-error').textContent = ''; });
  $('#fit-custom-base').addEventListener('change', showReference);
  $('#fit-custom-cancel').onclick = () => customDialog.close();
  $('#fit-custom').addEventListener('submit', e => {
    e.preventDefault();
    const id = 'custom_' + crypto.getRandomValues(new Uint32Array(2)).join('_');
    const entry = { id, name: $('#fit-custom-name').value, baseId: $('#fit-custom-base').value };
    try {
      draft.catalog = Fitness.catalog([entry, ...draft.catalog.customFoods]);
      draft[picking].add(id);
      customDialog.close();
      resetPicker();
      picker.querySelector('[data-food]')?.focus({ preventScroll: true });
    } catch (err) { showError(err, $('#fit-custom-error')); }
  });

  picker.addEventListener('click', e => {
    const button = e.target.closest('button');
    if (!button) return;
    const { food, pick, deleteFood } = button.dataset;
    if (button.id === 'fit-pick-cancel') return picker.close();
    if (button.id === 'fit-pick-ok') {
      preferences = draft;
      updatePreferences();
      return picker.close();
    }
    if (button.id === 'fit-custom-open') return openCustomFood();
    if (deleteFood) {
      draft.catalog = Fitness.catalog(draft.catalog.customFoods.filter(f => f.id !== deleteFood));
      draft.likedFoods.delete(deleteFood);
      draft.excludedFoods.delete(deleteFood);
      updateCategories($('#fit-category').value);
    }
    if (pick) picking = pick;
    if (button.id === 'fit-pick-clear') {
      for (const tile of picker.querySelectorAll('[data-food][aria-pressed=true]')) draft[picking].delete(tile.dataset.food);
    }
    if (food) {
      if (!draft[picking].delete(food)) {
        draft[picking === 'likedFoods' ? 'excludedFoods' : 'likedFoods'].delete(food);
        draft[picking].add(food);
      }
    }
    renderPicker(!!pick);
  });
  $('#fit-search').addEventListener('input', () => renderPicker(true));
  for (const id of ['#fit-in-stock', '#fit-selected', '#fit-category']) {
    $(id).addEventListener('change', () => renderPicker(true));
  }

  function readSettings() {
    const fields = $('#fit-form').elements;
    const goal = fields.goal.value, auto = fields.mode.value === 'auto';
    const kcal = +fields.kcal.value;
    const stats = auto ? Fitness.estimate({
      sex: fields.sex.value, age: +fields.age.value, height: +fields.height.value,
      weight: +fields.weight.value, activity: +fields.activity.value,
    }, goal) : Fitness.targets({ goal, kcal, protein: fields.protein.value ? +fields.protein.value : Math.round(kcal / 20) });
    const settings = {
      goal, kcal: stats.kcal, protein: stats.protein, diet: fields.diet.value,
      equipment: fields.equipment.value, sessions: +fields.sessions.value,
      stockMode: fields.stockMode.value, mealMode: fields.mealMode.value, onlyLiked: fields.onlyLiked.checked,
      likedFoods: [...preferences.likedFoods], excludedFoods: [...preferences.excludedFoods],
      customFoods: preferences.catalog.customFoods,
    };
    return { settings, stats };
  }

  function updateEstimate() {
    const form = $('#fit-form'), auto = form.elements.mode.value === 'auto';
    for (const [selector, hide] of [['#fit-auto', !auto], ['#fit-manual', auto]]) {
      $(selector).disabled = hide;
      $(selector).hidden = hide;
    }
    $('#fit-form-error').textContent = '';
    const out = $('#fit-estimate');
    if ([...form.querySelectorAll('[required]:enabled')].some(el => !el.value)) {
      out.textContent = auto ? '填好资料后，可查看每日热量和营养目标。' : '填写热量后，可查看每日营养目标。';
      return;
    }
    try {
      const { stats: s } = readSettings();
      out.innerHTML = `<strong>${s.kcal} 千卡 / 天</strong>
        <div>蛋白质 ${s.protein} 克 · 碳水 ${s.carbs} 克 · 脂肪 ${s.fat} 克</div>
        ${auto ? `<div>基础代谢 ${s.bmr} · 日消耗 ${s.tdee} 千卡 · BMI ${s.bmi}</div>` : ''}`;
    } catch (err) { out.textContent = err.message; }
  }

  async function generate(e) {
    e.preventDefault();
    if (busy) return;
    const id = seq;
    try {
      const { settings } = readSettings();
      if (settings.stockMode !== 'ignore') {
        setBusy(true);
        const inventory = await readStock();
        if (id !== seq) return;
        items = inventory;
        updatePreferences();
        if (!items && settings.stockMode === 'only') throw new Error('未能读取库存，请重试或选择不限库存。');
      }
      const plan = Fitness.buildWeek(settings, start, items || [], todayStr());
      if (week.plan && !await askConfirm('重新生成会替换这周的饮食、训练和打卡记录。已复制到每周菜单的内容会保留。', { title: '重新生成这周计划？', okText: '重新生成', danger: true })) return;
      if (id !== seq) return;
      await save(plan, !items && settings.stockMode === 'prefer' ? '库存读取失败，已按喜好生成计划' : '一周计划已保存');
      view.scrollTop = 0;
    } catch (err) { if (id === seq) showError(err, $('#fit-form-error')); }
    finally { if (id === seq) setBusy(false); }
  }

  function calendar(days, today) {
    return `<div class="fit-days">${days.map((day, i) => {
      const date = addDaysStr(start, i);
      const done = day.meals.filter(m => m.done).length + Number(day.workout.done);
      const total = 4 + Number(day.workout.minutes > 0);
      const kind = day.workout.minutes ? '训练' : '休息';
      return `<button type="button" data-fit-day="${i}" aria-pressed="${i === index}" ${date === today ? 'aria-current="date"' : ''}
        aria-label="${mdLabel(date)} 周${weekdays[i]}，${kind}，完成 ${done}/${total} 项">
        <span>${date === today ? '今天' : '周' + weekdays[i]}</span><b>${Number(date.slice(-2))}</b>
        <small class="${day.workout.minutes ? 'fit-active' : ''}">${done === total ? '已完成' : kind}</small>
      </button>`;
    }).join('')}</div>`;
  }

  function nutritionSummary(day, settings) {
    const amounts = planCatalog.nutrients(day.meals.flatMap(m => m.foods)), target = Fitness.targets(settings);
    const bars = [['protein', '蛋白质'], ['carbs', '碳水'], ['fat', '脂肪']].map(([key, label]) =>
      `<div class="fit-macro fit-${key}"><span>${label}</span><b>${Math.round(amounts[key])} <small>/ ${target[key]} 克</small></b>
        <div><i style="width:${Math.min(100, amounts[key] / target[key] * 100)}%"></i></div></div>`).join('');
    return `<section class="fit-card fit-summary">
      <div class="fit-energy"><div>预计热量 · ${Fitness.goals[settings.goal]}</div>
        <strong>${amounts.kcal}</strong> / ${target.kcal} 千卡</div>
      <div class="fit-macros">${bars}</div>
      ${button('setup', '调整计划', 'btn small')}
    </section>`;
  }

  function mealList(day, future) {
    const { stockMode, mealMode } = week.plan.settings;
    const stock = stockOn(selectedDate());
    const ids = [...new Set(day.meals.flatMap(m => m.foods.map(f => f.id)))];
    const estimates = ids.filter(id => planCatalog.foods[id].baseId).map(id => {
      const { name, baseId } = planCatalog.foods[id];
      return esc(name) + '按' + Fitness.foods[baseId].name + '估算';
    });
    const showStock = items && stockMode !== 'ignore';
    const matching = ids.filter(id => stock.has(id)).length;
    const rows = day.meals.map((meal, i) => {
      const title = meals[i];
      const portions = meal.foods.map(f => `<span${showStock && stock.has(f.id) ? ' class="fit-on-hand"' : ''}>${esc(planCatalog.foods[f.id].name)} ${f.grams}g</span>`).join(' ');
      return `<div class="fit-meal">
        <button type="button" class="fit-tick" data-tick="${i}" aria-label="${title}打卡" aria-pressed="${meal.done}" ${future ? 'disabled' : ''}>
          <span>${meal.done ? '✓' : ''}</span>
        </button>
        <button type="button" class="fit-dish" data-edit="${i}" aria-label="调整${title}，${esc(meal.name)}">
          <span class="fit-line">${title}<span>${planCatalog.nutrients(meal.foods).kcal} 千卡</span></span>
          <b>${esc(meal.name)}</b><small>${portions}</small>
        </button>${ICO('chevron-right')}
      </div>`;
    }).join('');
    return `<section class="fit-card fit-food">
      <h3>${ICO('utensils')}饮食规划<span>${day.meals.filter(m => m.done).length} / 4 餐</span></h3>
      <div class="fit-meal-mode">${mealMode === 'fixed' ? '每天固定' : '每天轮换'} · ${stockModes[stockMode || 'prefer']}
        ${showStock ? `<span>在库 ${matching} / ${ids.length} 种</span>` : !items && stockMode !== 'ignore' ? ' · 库存暂不可用' : ''}</div>
      ${rows}
      ${estimates.length ? `<p class="fit-note">${estimates.join('，')}。</p>` : ''}
      <p class="fit-note">${showStock ? '绿色标记表示有库存，请核对余量。' : ''}点餐名可调整食材或固定这餐。${weightNote}${future ? '当天起可打卡。' : ''}</p>
    </section>`;
  }

  function training(day, days, future) {
    const w = day.workout;
    const weekCount = days.filter(d => d.workout.done).length;
    const planned = days.filter(d => d.workout.minutes > 0).length;
    return `<section class="fit-card fit-training">
      <h3 tabindex="-1">${ICO('dumbbell')}锻炼规划${button('workout', '调整', 'fit-text')}</h3>
      <div class="fit-routine">
        <b>${esc(w.name)}</b>${w.minutes ? `<span>${ICO('clock')}${w.minutes} 分钟</span>` : ''}
      </div>
      ${w.moves.length ? `<ol>${w.moves.map(move => `<li>${esc(move)}</li>`).join('')}</ol>` : ''}
      ${w.minutes ? `<p class="fit-note">力量训练前后各留约 5 分钟热身和放松，组间休息 60–90 秒。量力而行，疼痛时停止。</p>
        <button class="btn block ${w.done ? 'fit-done' : 'primary'}" type="button" data-tick="workout" aria-pressed="${w.done}" ${future ? 'disabled' : ''}>
          ${ICO('check-circle')}${w.done ? '已完成 · 取消打卡' : future ? '训练当天可打卡' : '完成训练'}
        </button>` : '<p class="fit-note">今天留给恢复，可以轻松散步或充分休息。</p>'}
      <div class="fit-line fit-progress">本周锻炼<span>已完成 ${weekCount} / ${planned} 次</span></div>
    </section>`;
  }

  function renderDay() {
    const { settings, days } = week.plan;
    planCatalog = Fitness.catalog(settings.customFoods);
    const day = days[index], today = todayStr(), future = selectedDate() > today;
    const w = day.workout;
    content.innerHTML = `${calendar(days, today)}
      ${nutritionSummary(day, settings)}
      <button type="button" class="fit-jump" data-fit="jump">
        ${ICO('dumbbell')}<b>锻炼 · ${esc(w.name)}</b>
        ${w.done ? '已完成' : w.minutes ? w.minutes + ' 分钟' : ''}${ICO('chevron-down')}
      </button>
      <div class="fit-grid">
        ${mealList(day, future)}
        <div>
          ${training(day, days, future)}
          <section class="fit-card fit-copy">
            <h3>${ICO('calendar')}每周菜单</h3>
            <p class="fit-note">把这周的早、午、晚餐复制到家庭菜单，再按库存生成采购清单。</p>
            ${button('copy', '只填入空餐次', 'btn block')}
          </section>
          ${notice}
        </div>
      </div>`;
  }

  async function tick(which) {
    if (selectedDate() > todayStr()) return;
    const plan = structuredClone(week.plan), day = plan.days[index];
    const item = which === 'workout' ? day.workout : day.meals[+which];
    item.done = !item.done;
    await save(plan);
    $(`[data-tick="${which}"]`)?.focus({ preventScroll: true });
  }

  async function weekAction(action) {
    const id = seq, deleting = action === 'delete';
    const ok = deleting
      ? await askConfirm('会删除该成员这周的计划和打卡，已复制的菜单仍会保留。', { title: '删除这周计划？', okText: '删除', danger: true })
      : await askConfirm('复制一人份三餐及食材克数，跳过已有安排。加餐不会复制，之后修改计划也不会同步。', { title: '填入家庭每周菜单？', okText: '确认复制' });
    if (!ok || id !== seq) return;
    setBusy(true);
    try {
      if (deleting) {
        await postJson(endpoint, key(), 'DELETE');
        if (id === seq) { toast('已删除这周计划'); load(selectedDate()); }
      } else {
        const { added } = await postJson('/api/fitness/menu', key());
        if (id === seq) {
          const date = start;
          toast(added ? `已填入 ${added} 餐，保留 ${21 - added} 餐` : '每周菜单已排满，未修改', 5000,
            { label: '查看菜单', onClick: () => openMenu(date) });
        }
      }
    } finally {
      if (id === seq) setBusy(false);
    }
  }

  view.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b || busy || b.disabled) return;
    const { fit, fitWeek, fitDay, tick: which, edit } = b.dataset;
    try {
      if (fitWeek != null) load(+fitWeek ? addDaysStr(start, +fitWeek * 7) : todayStr());
      if (fitDay != null) { index = +fitDay; renderDay(); $(`[data-fit-day="${index}"]`).focus({ preventScroll: true }); }
      if (which != null) await tick(which);
      if (edit != null) editMeal(+edit);
      if (fit === 'jump') {
        $('.fit-training h3').focus({ preventScroll: true });
        $('.fit-training').scrollIntoView({ block: 'start' });
      }
      if (fit === 'workout') editWorkout();
      if (fit === 'setup') setup();
      if (fit === 'pick-foods') openPicker();
      if (fit === 'cancel-setup') render();
      if (fit === 'retry') member.value ? load(selectedDate()) : enter();
      if (fit === 'copy' || fit === 'delete') await weekAction(fit);
    } catch (err) { showError(err); }
  });

  function openEditor(title, html) {
    $('#fit-editor-title').textContent = title;
    $('#fit-edit-error').textContent = '';
    $('#fit-fields').innerHTML = html;
    editor.showModal();
    $('#fit-editor .sheet-scroll').scrollTop = 0;
  }

  function foodRow({ id, grams }) {
    return `<div class="fit-ingredient">
      <select aria-label="食材">${foodOptions(planCatalog, id)}</select>
      <input class="fit-grams" aria-label="克数" type="number" min="1" max="3000" inputmode="numeric" required value="${grams}">克
      <button type="button" class="icon-btn" aria-label="移除食材">${ICO('x')}</button>
    </div>`;
  }

  function readFoods() {
    return [...$('#fit-ingredients').children].map(row => ({
      id: row.querySelector('select').value, grams: +row.querySelector('input').value,
    }));
  }

  function updateMeal() {
    const foods = readFoods();
    $('#fit-add').disabled = foods.length >= 15;
    const totals = planCatalog.nutrients(foods);
    $('#fit-meal-totals').textContent = `${totals.kcal} 千卡 · 蛋白质 ${totals.protein}g · 碳水 ${totals.carbs}g · 脂肪 ${totals.fat}g`;
  }

  function editMeal(slot) {
    editing = slot;
    const meal = week.plan.days[index].meals[slot];
    const settings = week.plan.settings;
    openEditor(`调整${meals[slot]}`, `
      <label>餐名<input id="fit-meal-name" required maxlength="50" value="${esc(meal.name)}"></label>
      <div class="fit-line">食材份量<button type="button" id="fit-change" class="fit-text">换个推荐</button></div>
      <div id="fit-ingredients">${meal.foods.map(foodRow).join('')}</div>
      <button type="button" class="btn small" id="fit-add">${ICO('plus')}添加食材</button>
      <p class="fit-note">按可食部分称重，${weightNote}鸡蛋去壳约 50 克一个。</p>
      <div id="fit-meal-totals" aria-live="polite"></div>
      <label class="fit-check fit-repeat"><input type="checkbox" id="fit-repeat">也用于本周其他未打卡的${meals[slot]}</label>`);
    const list = $('#fit-ingredients');
    list.addEventListener('input', updateMeal);
    list.addEventListener('click', e => {
      const remove = e.target.closest('button');
      if (remove) { remove.closest('.fit-ingredient').remove(); updateMeal(); }
    });
    $('#fit-add').onclick = () => {
      list.insertAdjacentHTML('beforeend', foodRow({ id: 'rice', grams: 100 }));
      list.lastElementChild.querySelector('select').focus();
      updateMeal();
    };
    let offset = index;
    $('#fit-change').onclick = async () => {
      const id = seq, change = $('#fit-change'), error = $('#fit-edit-error');
      change.disabled = true;
      error.textContent = '';
      try {
        if (settings.stockMode !== 'ignore') {
          const inventory = await readStock();
          if (id !== seq || !editor.open || change !== $('#fit-change')) return;
          if (!inventory && settings.stockMode === 'only') throw new Error('库存读取失败，请重试。');
          items = inventory;
        }
        const name = $('#fit-meal-name');
        const stock = stockOn($('#fit-repeat').checked ? addDaysStr(start, 6) : selectedDate());
        let next = Fitness.dayMeals(settings, ++offset, stock)[slot];
        if (next.name === name.value) next = Fitness.dayMeals(settings, ++offset, stock)[slot];
        if (next.name === name.value) throw new Error('当前条件下暂无其他搭配，可以手动调整食材。');
        name.value = next.name;
        list.innerHTML = next.foods.map(foodRow).join('');
        updateMeal();
      } catch (err) { showError(err, error); }
      finally { change.disabled = false; }
    };
    updateMeal();
  }

  function editWorkout() {
    editing = 'workout';
    const current = week.plan.days[index].workout;
    const templates = Fitness.workouts(week.plan.settings);
    openEditor('调整训练', `
      <label>切换训练方案<select id="fit-preset"><option value="">当前安排</option>${options(templates.map(t => t.name))}</select></label>
      <label>训练名称<input id="fit-workout-name" maxlength="50" required></label>
      <label>预计分钟数（休息日填 0）<input id="fit-minutes" type="number" inputmode="numeric" required min="0" max="300"></label>
      <label>动作和组次（每行一项）<textarea id="fit-moves" rows="6" placeholder="例如，徒手深蹲 2 组 × 10 次"></textarea></label>`);
    function fill(w) {
      $('#fit-workout-name').value = w.name;
      $('#fit-minutes').value = w.minutes;
      $('#fit-moves').value = w.moves.join('\n');
    }
    $('#fit-preset').onchange = e => fill(templates[e.target.value] || current);
    fill(current);
  }

  $('#fit-cancel').onclick = () => { if (!busy) editor.close(); };
  editor.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  $('#fit-edit').addEventListener('submit', async e => {
    e.preventDefault();
    if (busy) return;
    const plan = structuredClone(week.plan), day = plan.days[index];
    if (editing === 'workout') {
      const minutes = +$('#fit-minutes').value;
      day.workout = {
        name: $('#fit-workout-name').value, minutes,
        moves: $('#fit-moves').value.split('\n').map(s => s.trim()).filter(Boolean),
        done: minutes > 0 && day.workout.done,
      };
    } else {
      Fitness.setMeal(plan.days, index, editing, { name: $('#fit-meal-name').value, foods: readFoods() }, $('#fit-repeat').checked);
    }
    try { await save(plan, '已保存调整'); }
    catch (err) { showError(err, $('#fit-edit-error')); }
  });

  return { enter, leave };
}
