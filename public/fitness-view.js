'use strict';
window.FitnessView = { create: createFitnessView };

function createFitnessView(view, helpers) {
  const { api, postJson, askConfirm, toast, esc, ICO, todayStr, mondayOf, mdLabel, addDaysStr, openMenu } = helpers;
  const $ = selector => view.querySelector(selector);
  const content = $('#fit-content'), member = $('#fit-member'), editor = $('#fit-editor');
  const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
  const meals = ['早餐', '午餐', '晚餐', '加餐'];
  const endpoint = '/api/fitness/week';
  let seq = 0, busy = false, week, start, index, editing;
  const selectedDate = () => addDaysStr(start, index);
  const key = () => ({ start, member: Number(member.value), version: week.version });
  const options = (items, current) => Object.entries(items).map(([value, label]) =>
    `<option value="${esc(value)}"${String(current) === value ? ' selected' : ''}>${esc(label)}</option>`).join('');
  const button = (action, label, cls = 'btn small') => `<button type="button" class="${cls}" data-fit="${action}">${label}</button>`;
  const notice = '<p class="fit-note">仅供一般成年人参考。请核对过敏原，孕哺期、有慢性病或运动损伤时请先咨询专业人士。</p>';

  function leave() {
    seq++;
    if (editor.open) editor.close();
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
      const result = await api(`${endpoint}?member=${member.value}&start=${start}`);
      if (id !== seq) return;
      week = result;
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
    const choice = (name, values, selected) => `<div class="fit-choice">${Object.entries(values).map(([k, label]) =>
      `<label><input type="radio" name="${name}" value="${k}" ${selected === k ? 'checked' : ''}><span>${label}</span></label>`).join('')}</div>`;
    const number = (name, label, min, max, step, value = '', placeholder = '') =>
      `<label>${label}<input name="${name}" type="number" inputmode="${step === 1 ? 'numeric' : 'decimal'}" min="${min}" max="${max}"
        step="${step}" value="${value}" placeholder="${placeholder}" ${name === 'protein' ? '' : 'required'}></label>`;
    content.innerHTML = `<form id="fit-form" class="fit-grid" autocomplete="off">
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
      <div>
        <section class="fit-card">
          <h3>${ICO('calendar')}一周安排</h3>
          <label>饮食偏好<select name="diet">${options({ mixed: '荤素搭配', vegetarian: '蛋奶素' }, initial.diet)}</select></label>
          <div class="fit-pair">
            <label>锻炼频率<select name="sessions">${options({ 1: '每周 1 次', 2: '每周 2 次', 3: '每周 3 次', 4: '每周 4 次', 5: '每周 5 次' }, initial.sessions)}</select></label>
            <label>可用器材<select name="equipment">${options({ home: '徒手', dumbbell: '有哑铃' }, initial.equipment)}</select></label>
          </div>
          <p class="fit-note">每天安排三餐和一次加餐，训练与休息按周分配。生成后可以单独调整。</p>
          <p class="fit-note">目标、计划与打卡保存在本站。持有家庭密码的成员均可查看、修改。</p>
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
    form.addEventListener('submit', generate);
    updateEstimate();
    view.scrollTop = 0;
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
    try {
      const { settings } = readSettings();
      if (week.plan && !await askConfirm('重新生成会替换这周的饮食、训练和打卡记录。已复制到每周菜单的内容会保留。', { title: '重新生成这周计划？', okText: '重新生成', danger: true })) return;
      await save(Fitness.buildWeek(settings, start), '一周计划已保存');
      view.scrollTop = 0;
    } catch (err) { showError(err, $('#fit-form-error')); }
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
    const amounts = Fitness.nutrients(day.meals.flatMap(m => m.foods)), target = Fitness.targets(settings);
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
    const rows = day.meals.map((meal, i) => {
      const title = meals[i];
      const portions = meal.foods.map(f => `<span>${Fitness.foods[f.id].name} ${f.grams}g</span>`).join(' ');
      return `<div class="fit-meal">
        <button type="button" class="fit-tick" data-tick="${i}" aria-label="${title}打卡" aria-pressed="${meal.done}" ${future ? 'disabled' : ''}>
          <span>${meal.done ? '✓' : ''}</span>
        </button>
        <button type="button" class="fit-dish" data-edit="${i}" aria-label="调整${title}，${esc(meal.name)}">
          <span class="fit-line">${title}<span>${Fitness.nutrients(meal.foods).kcal} 千卡</span></span>
          <b>${esc(meal.name)}</b><small>${portions}</small>
        </button>${ICO('chevron-right')}
      </div>`;
    }).join('');
    return `<section class="fit-card fit-food">
      <h3>${ICO('utensils')}饮食规划<span>${day.meals.filter(m => m.done).length} / 4 餐</span></h3>
      ${rows}
      <p class="fit-note">点餐名可调整食材。份量按可食部分估算，谷物按干重，肉菜按生重。${future ? '当天起可打卡。' : ''}</p>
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

  const foodNames = Object.fromEntries(Object.entries(Fitness.foods).map(([id, food]) => [id, food.name]));
  function foodRow({ id, grams }) {
    return `<div class="fit-ingredient">
      <select aria-label="食材">${options(foodNames, id)}</select>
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
    const totals = Fitness.nutrients(foods);
    $('#fit-meal-totals').textContent = `${totals.kcal} 千卡 · 蛋白质 ${totals.protein}g · 碳水 ${totals.carbs}g · 脂肪 ${totals.fat}g`;
  }

  function editMeal(slot) {
    editing = slot;
    const meal = week.plan.days[index].meals[slot];
    openEditor(`调整${meals[slot]}`, `
      <label>餐名<input id="fit-meal-name" required maxlength="50" value="${esc(meal.name)}"></label>
      <div class="fit-line">食材份量<button type="button" id="fit-change" class="fit-text">换个推荐</button></div>
      <div id="fit-ingredients">${meal.foods.map(foodRow).join('')}</div>
      <button type="button" class="btn small" id="fit-add">${ICO('plus')}添加食材</button>
      <p class="fit-note">按可食部分称重，谷物按干重，肉菜按生重。鸡蛋去壳约 50 克一个。</p>
      <div id="fit-meal-totals" aria-live="polite"></div>`);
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
    $('#fit-change').onclick = () => {
      const name = $('#fit-meal-name');
      let next = Fitness.dayMeals(week.plan.settings, ++offset)[slot];
      if (next.name === name.value) next = Fitness.dayMeals(week.plan.settings, ++offset)[slot];
      name.value = next.name;
      list.innerHTML = next.foods.map(foodRow).join('');
      updateMeal();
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
      day.meals[editing].name = $('#fit-meal-name').value;
      day.meals[editing].foods = readFoods();
    }
    try { await save(plan, '已保存调整'); }
    catch (err) { showError(err, $('#fit-edit-error')); }
  });

  return { enter, leave };
}
