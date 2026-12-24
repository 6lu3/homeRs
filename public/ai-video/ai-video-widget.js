/* AI 创作组件：文生视频 / 图生视频 / 图片生成，原生 Web Component + Shadow DOM，样式完全隔离。
   用法：<script src="/ai-video/ai-video-widget.js"></script> <ai-video-studio></ai-video-studio>
   属性：api-base（默认 /api/ai-video）、history-limit（默认 50）、default-model */
(function (global) {
  'use strict';

  var STATUS_LABELS = {
    queued: '排队中',
    submitting: '提交中',
    submitted: '已提交',
    processing: '生成中',
    succeeded: '已完成',
    failed: '失败',
  };
  var TERMINAL = { succeeded: true, failed: true };
  var MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
  var IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
  var IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp'];

  var IDEAS = {
    text: [
      '电影感海边日落，一只橘猫在沙滩上奔跑，镜头缓慢跟随',
      '雨夜霓虹街道，宇航员撑着透明伞走过，赛博朋克风格',
      '清晨薄雾中的山谷航拍，阳光穿过云层洒向溪流',
    ],
    image2video: [
      '镜头缓慢推进，人物微笑转头，发丝轻轻扬起',
      '画面中的云朵缓慢流动，光影柔和变化，保持主体稳定',
      '镜头环绕主体缓慢旋转一周，背景轻微虚化',
    ],
    image: [
      '一只戴着宇航头盔的橘猫，棚拍光，超清细节，浅色背景',
      '水墨风格江南山水，留白构图，版画质感',
      '等距视角迷你咖啡馆，柔和暖光，3D 渲染',
    ],
  };

  function statusLabel(status) {
    return STATUS_LABELS[status] || '处理中';
  }

  function modeForProfile(p) {
    if (!p) return 'text';
    if (p.kind === 'image') return 'image';
    if (p.requiresImage) return 'image2video';
    return 'text';
  }

  function groupModelsByMode(models) {
    var groups = { text: [], image2video: [], image: [] };
    (models || []).forEach(function (m) {
      if (!m) return;
      groups[modeForProfile(m)].push(m);
    });
    return groups;
  }

  function buildTaskPayload(input) {
    var src = input || {};
    var kind = src.kind === 'image' ? 'image' : 'video';
    var payload = {
      model: String(src.model || '').trim(),
      prompt: String(src.prompt || '').trim(),
    };
    if (kind === 'image') {
      payload.size = String(src.size || src.resolution || '').trim();
      if (src.imageId) payload.image_id = String(src.imageId);
    } else {
      payload.duration = Number(src.duration);
      payload.resolution = String(src.resolution || '').trim();
      if (src.imageId) payload.image_id = String(src.imageId);
    }
    return payload;
  }

  function validateUploadFile(file) {
    if (!file) return '请选择图片';
    var type = String(file.type || '').toLowerCase();
    if (IMAGE_TYPES.indexOf(type) === -1) return '只支持 PNG / JPEG / WebP 图片';
    if (!Number(file.size)) return '图片文件为空';
    if (Number(file.size) > MAX_UPLOAD_BYTES) return '图片不能超过 10MB';
    return '';
  }

  function retrySuggestion(task) {
    if (!task || !task.error) return '';
    var code = task.error.code || '';
    if (code === 'content_moderation') return '提示词可能触发了内容审核，请修改描述后重新提交。';
    if (code === 'invalid_params') return '当前模型不支持所选参数，请调整模型、时长、分辨率或参考图片后重试。';
    if (code === 'invalid_image') return '参考图片无效或已失效，请重新上传后再提交。';
    if (code === 'quota_exceeded') return '今日额度已用完，请明天再试。';
    if (code === 'upstream_auth' || code === 'insufficient_balance') return '请联系站点管理员检查 AI 服务配置。';
    if (task.error.retryable) return '这是临时问题，可以点击“重新提交”再试一次。';
    return '请调整参数或稍后重新提交。';
  }

  function canRetry(task) {
    if (!task || task.status !== 'failed') return false;
    if (task.error && ['content_moderation', 'invalid_params', 'invalid_image'].indexOf(task.error.code) !== -1) return false;
    return true;
  }

  function formatTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function formatBytes(n) {
    var v = Number(n) || 0;
    if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + 'MB';
    if (v >= 1024) return Math.round(v / 1024) + 'KB';
    return v + 'B';
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function isImageTask(task) {
    if (!task) return false;
    return task.kind === 'image' || IMAGE_EXTS.indexOf(String(task.ext || '').toLowerCase()) !== -1;
  }

  function taskKind(task) {
    return isImageTask(task) ? 'image' : 'video';
  }

  function taskStatusGroup(task) {
    if (task && task.status === 'succeeded') return 'succeeded';
    if (task && task.status === 'failed') return 'failed';
    return 'active';
  }

  // 作品库筛选：kind=all|video|image，status=all|succeeded|failed|active；排序为 进行中 → 已完成 → 失败。
  function filterHistory(tasks, filters) {
    var f = filters || {};
    var kind = f.kind === 'video' || f.kind === 'image' ? f.kind : 'all';
    var status = ['succeeded', 'failed', 'active'].indexOf(f.status) !== -1 ? f.status : 'all';
    var order = { active: 0, succeeded: 1, failed: 2 };
    return (tasks || [])
      .filter(function (t) {
        if (!t) return false;
        if (kind !== 'all' && taskKind(t) !== kind) return false;
        if (status !== 'all' && taskStatusGroup(t) !== status) return false;
        return true;
      })
      .map(function (t, i) { return { t: t, i: i }; })
      .sort(function (a, b) {
        var d = order[taskStatusGroup(a.t)] - order[taskStatusGroup(b.t)];
        return d !== 0 ? d : a.i - b.i;
      })
      .map(function (x) { return x.t; });
  }

  function historyCounts(tasks) {
    var c = { all: 0, video: 0, image: 0, succeeded: 0, failed: 0, active: 0 };
    (tasks || []).forEach(function (t) {
      if (!t) return;
      c.all++;
      c[taskKind(t)]++;
      c[taskStatusGroup(t)]++;
    });
    return c;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      STATUS_LABELS, statusLabel, modeForProfile, groupModelsByMode, buildTaskPayload,
      validateUploadFile, retrySuggestion, canRetry, formatTime, formatBytes, isImageTask, escapeHtml,
      filterHistory, historyCounts,
    };
  }
  if (typeof global.HTMLElement === 'undefined' || typeof global.customElements === 'undefined') return;

  var CSS = `
    :host {
      display: block;
      color: var(--text, #1e293b);
      font: inherit;
      line-height: 1.55;
      --aiv-accent: var(--primary, #2563eb);
      --aiv-accent-dark: var(--primary-dark, #1d4ed8);
      --aiv-accent-soft: var(--primary-soft, #eff6ff);
      --aiv-bg: var(--card, #ffffff);
      --aiv-field: var(--field-bg, #f8fafc);
      --aiv-border: var(--border, #e2e8f0);
      --aiv-muted: var(--muted, #64748b);
      --aiv-radius: var(--radius-card, 18px);
      --aiv-btn-radius: var(--radius-btn, 12px);
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    button, input, select, textarea { font: inherit; color: inherit; }
    .wrap { max-width: 1120px; margin: 0 auto; }
    .layout { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr); gap: 16px; align-items: start; }
    @media (max-width: 900px) { .layout { grid-template-columns: 1fr; } }
    .card {
      background: var(--aiv-bg);
      border: 1px solid var(--aiv-border);
      border-radius: var(--aiv-radius);
      box-shadow: 0 10px 30px -18px rgba(15, 23, 42, .25), 0 1px 2px rgba(15, 23, 42, .04);
      padding: 18px;
    }
    .composer { display: grid; gap: 14px; }
    .hero { display: flex; gap: 12px; align-items: center; padding: 2px 2px 4px; }
    .hero-icon {
      width: 40px; height: 40px; flex: none; border-radius: 12px; display: grid; place-items: center;
      background: linear-gradient(135deg, var(--aiv-accent), #7c3aed); color: #fff;
      box-shadow: 0 8px 18px -8px rgba(37, 99, 235, .65);
    }
    .hero-icon svg { width: 22px; height: 22px; }
    .hero-title { margin: 0; font-size: 17px; font-weight: 700; letter-spacing: .01em; }
    .hero-sub { margin: 2px 0 0; font-size: 12.5px; color: var(--aiv-muted); }
    .tabs {
      display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 4px;
      padding: 4px; border-radius: 14px; background: var(--aiv-field); border: 1px solid var(--aiv-border);
    }
    .tab {
      border: 0; background: transparent; color: var(--aiv-muted); font-weight: 600; font-size: 14px;
      padding: 8px 10px; border-radius: 10px; cursor: pointer; transition: background .18s, color .18s, box-shadow .18s;
      display: flex; align-items: center; justify-content: center; gap: 6px; white-space: nowrap;
    }
    .tab:hover { color: var(--text, #1e293b); }
    .tab[aria-selected="true"] {
      background: var(--aiv-bg); color: var(--aiv-accent-dark);
      box-shadow: 0 1px 3px rgba(15, 23, 42, .12), 0 0 0 1px rgba(37, 99, 235, .08);
    }
    .tab .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; opacity: .55; }
    .field { display: grid; gap: 6px; }
    .label-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    label, .field-label { font-size: 13px; font-weight: 600; color: var(--text, #334155); }
    .hint { font-size: 12px; color: var(--aiv-muted); }
    .hint.over { color: #b91c1c; font-weight: 600; }
    select, textarea, input[type="number"] {
      width: 100%; background: var(--aiv-field); border: 1px solid var(--aiv-border);
      border-radius: var(--aiv-btn-radius); padding: 10px 12px; outline: none;
      transition: border-color .15s, box-shadow .15s, background .15s;
    }
    select:focus, textarea:focus, input[type="number"]:focus, .dropzone:focus-visible {
      border-color: var(--aiv-accent); box-shadow: 0 0 0 3px rgba(37, 99, 235, .14); background: var(--aiv-bg);
    }
    select { appearance: none; cursor: pointer; padding-right: 34px;
      background-image: linear-gradient(45deg, transparent 50%, #94a3b8 50%), linear-gradient(135deg, #94a3b8 50%, transparent 50%);
      background-position: calc(100% - 18px) 55%, calc(100% - 13px) 55%;
      background-size: 5px 5px, 5px 5px; background-repeat: no-repeat;
    }
    textarea { min-height: 108px; resize: vertical; line-height: 1.6; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip {
      border: 1px solid var(--aiv-border); background: var(--aiv-bg); color: var(--text, #334155);
      border-radius: 999px; padding: 5px 12px; font-size: 13px; cursor: pointer; line-height: 1.5;
      transition: background .15s, border-color .15s, color .15s;
    }
    .chip:hover { border-color: #cbd5e1; background: var(--aiv-field); }
    .chip[aria-pressed="true"] {
      background: var(--aiv-accent-soft); border-color: var(--aiv-accent); color: var(--aiv-accent-dark); font-weight: 600;
    }
    .idea-chip {
      border: 1px dashed var(--aiv-border); background: transparent; color: var(--aiv-muted);
      border-radius: 999px; padding: 4px 10px; font-size: 12px; cursor: pointer; max-width: 100%;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .idea-chip:hover { color: var(--aiv-accent-dark); border-color: var(--aiv-accent); background: var(--aiv-accent-soft); }
    .params { display: grid; gap: 12px; }
    .custom-dur { display: flex; align-items: center; gap: 8px; margin-top: 2px; }
    .custom-dur input { max-width: 130px; padding: 7px 10px; }
    .dropzone {
      border: 1.5px dashed #cbd5e1; border-radius: 14px; background: var(--aiv-field);
      padding: 16px; cursor: pointer; transition: border-color .15s, background .15s;
      outline: none; position: relative;
    }
    .dropzone:hover, .dropzone.drag { border-color: var(--aiv-accent); background: var(--aiv-accent-soft); }
    .dz-empty { display: grid; justify-items: center; gap: 4px; text-align: center; padding: 8px 4px; }
    .dz-icon {
      width: 38px; height: 38px; border-radius: 50%; display: grid; place-items: center;
      background: var(--aiv-bg); border: 1px solid var(--aiv-border); color: var(--aiv-accent);
    }
    .dz-icon svg { width: 20px; height: 20px; }
    .dz-tip { font-size: 14px; font-weight: 600; }
    .dz-preview { display: flex; gap: 12px; align-items: center; }
    .dz-preview img {
      width: 76px; height: 76px; flex: none; object-fit: cover; border-radius: 10px;
      border: 1px solid var(--aiv-border); background: #0f172a; display: block;
    }
    .dz-meta { min-width: 0; display: grid; gap: 2px; font-size: 13px; }
    .dz-meta .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
    .dz-loading {
      position: absolute; inset: 0; border-radius: 14px; background: rgba(255, 255, 255, .78);
      display: grid; place-items: center; font-size: 13px; font-weight: 600; color: var(--aiv-accent-dark);
      backdrop-filter: blur(1px);
    }
    .link-btn {
      border: 0; background: transparent; color: var(--aiv-accent-dark); padding: 2px 0;
      cursor: pointer; font-size: 12.5px; text-decoration: underline; text-underline-offset: 2px;
    }
    .link-btn:hover { color: var(--aiv-accent); }
    .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding-top: 2px; }
    .btn, button.primary, button.ghost, a.btn {
      border: 0; border-radius: var(--aiv-btn-radius); padding: 10px 18px; cursor: pointer;
      font-weight: 600; font-size: 14px; text-decoration: none; display: inline-flex;
      align-items: center; justify-content: center; gap: 6px; transition: transform .12s, box-shadow .15s, opacity .15s;
    }
    button.primary, a.btn.primary {
      background: linear-gradient(135deg, var(--aiv-accent), #4f46e5); color: #fff;
      box-shadow: 0 10px 20px -10px rgba(37, 99, 235, .75);
    }
    button.primary:hover:not(:disabled), a.btn.primary:hover { transform: translateY(-1px); }
    button.primary:disabled { opacity: .55; cursor: not-allowed; transform: none; box-shadow: none; }
    button.ghost, a.btn.ghost {
      background: var(--aiv-bg); color: var(--aiv-accent-dark); border: 1px solid var(--aiv-border);
    }
    button.ghost:hover, a.btn.ghost:hover { background: var(--aiv-field); }
    .spinner {
      width: 14px; height: 14px; border-radius: 50%; border: 2px solid rgba(255, 255, 255, .45);
      border-top-color: #fff; animation: spin .8s linear infinite; display: inline-block;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    .notice { border-radius: 12px; padding: 10px 12px; font-size: 13.5px; }
    .notice.err { color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; }
    .notice a { color: inherit; font-weight: 600; }
    .side { display: grid; gap: 16px; }
    .card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
    .card-head h3 { margin: 0; font-size: 15px; font-weight: 700; }
    .result { min-height: 0; scroll-margin-top: 12px; }
    .result-empty {
      display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center;
      column-gap: 12px; row-gap: 2px; padding: 4px 2px; text-align: left;
    }
    .result-empty .orb {
      grid-row: 1 / span 2; width: 40px; height: 40px; border-radius: 12px; display: grid; place-items: center;
      background: var(--aiv-accent-soft); color: var(--aiv-accent); border: 1px solid rgba(37, 99, 235, .15);
    }
    .result-empty .orb svg { width: 20px; height: 20px; }
    .result-empty-title { grid-column: 2; font-weight: 700; font-size: 14px; }
    .result-empty .hint { grid-column: 2; font-size: 12.5px; }
    .status-line { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 13px; }
    .badge {
      display: inline-flex; align-items: center; gap: 4px; padding: 2px 9px; border-radius: 999px;
      font-size: 12px; font-weight: 600; background: var(--aiv-accent-soft); color: var(--aiv-accent-dark); white-space: nowrap;
    }
    .badge.failed { background: #fef2f2; color: #b91c1c; }
    .badge.succeeded { background: #ecfdf5; color: #047857; }
    .badge.pending { background: #fffbeb; color: #b45309; }
    .badge.kind { background: #f1f5f9; color: #475569; }
    .spacer { flex: 1; }
    .meta { font-size: 12px; color: var(--aiv-muted); word-break: break-word; }
    .bar { height: 8px; border-radius: 999px; background: var(--aiv-field); overflow: hidden; margin-top: 10px; }
    .bar > i { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--aiv-accent), #7c3aed); transition: width .3s; }
    .bar.indeterminate > i { width: 35%; animation: slide 1.25s infinite ease-in-out; }
    @keyframes slide { from { transform: translateX(-110%); } to { transform: translateX(320%); } }
    .media-frame {
      margin-top: 12px; border-radius: 14px; overflow: hidden; background: #0b1220;
      border: 1px solid var(--aiv-border); position: relative;
    }
    .media-frame.image { background: repeating-conic-gradient(#f1f5f9 0% 25%, #e2e8f0 0% 50%) 50% / 20px 20px; display: grid; place-items: center; }
    .result-media { display: block; width: 100%; max-height: 70vh; }
    .media-frame.image .result-media { width: auto; max-width: 100%; max-height: 70vh; object-fit: contain; }
    .result-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
    .result-prompt {
      margin-top: 10px; padding: 10px 12px; border-radius: 12px; background: var(--aiv-field);
      font-size: 13px; color: #475569; word-break: break-word; white-space: pre-wrap;
    }
    .skeleton {
      margin-top: 12px; border-radius: 14px; min-height: 160px;
      background: linear-gradient(100deg, #f1f5f9 20%, #e2e8f0 40%, #f1f5f9 60%);
      background-size: 200% 100%; animation: shimmer 1.4s infinite linear;
    }
    @keyframes shimmer { to { background-position: -200% 0; } }
    .library-card { margin-top: 16px; }
    .lib-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
    .lib-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px; }
    .lib-title h3 { margin: 0; font-size: 16px; font-weight: 700; }
    .lib-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .btn.sm, button.sm { padding: 7px 12px; font-size: 12.5px; border-radius: 10px; }
    button.danger { background: #fff; color: #b91c1c; border: 1px solid #fecaca; }
    button.danger:hover:not(:disabled) { background: #fef2f2; border-color: #fca5a5; }
    button.danger.solid { background: #dc2626; color: #fff; border-color: #dc2626; }
    button.danger.solid:hover:not(:disabled) { background: #b91c1c; }
    button.ghost:disabled, button.danger:disabled { opacity: .45; cursor: not-allowed; }
    .confirm-bar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
      padding: 10px 12px; margin-bottom: 12px; border-radius: 12px;
      background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; font-size: 13px;
    }
    .confirm-actions { display: flex; gap: 8px; }
    .notice.ok { color: #047857; background: #ecfdf5; border: 1px solid #a7f3d0; margin-bottom: 12px; }
    .notice.info {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
      color: #1d4ed8; background: #eff6ff; border: 1px solid #bfdbfe; margin-bottom: 4px;
    }
    .lib-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; }
    .seg {
      display: inline-flex; gap: 3px; padding: 3px; border-radius: 12px;
      background: var(--aiv-field); border: 1px solid var(--aiv-border);
    }
    .seg-btn {
      border: 0; background: transparent; color: var(--aiv-muted); font-weight: 600; font-size: 13px;
      padding: 6px 12px; border-radius: 9px; cursor: pointer; white-space: nowrap; transition: background .15s, color .15s;
    }
    .seg-btn:hover { color: var(--text, #1e293b); }
    .seg-btn[aria-pressed="true"] {
      background: var(--aiv-bg); color: var(--aiv-accent-dark);
      box-shadow: 0 1px 3px rgba(15, 23, 42, .12), 0 0 0 1px rgba(37, 99, 235, .08);
    }
    .lib-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
    .lib-item {
      display: flex; flex-direction: column; width: 100%; padding: 0; overflow: hidden; text-align: left;
      background: var(--aiv-bg); color: inherit; border: 1px solid var(--aiv-border); border-radius: 14px;
      cursor: pointer; transition: border-color .15s, box-shadow .15s, opacity .15s, transform .15s;
    }
    .lib-item:hover { border-color: #cbd5e1; box-shadow: 0 8px 20px -14px rgba(15, 23, 42, .35); transform: translateY(-1px); }
    .lib-item[aria-current="true"] { border-color: var(--aiv-accent); box-shadow: 0 0 0 2px rgba(37, 99, 235, .16); }
    .lib-item.is-failed { opacity: .72; border-color: #fee2e2; }
    .lib-item.is-failed:hover, .lib-item.is-failed[aria-current="true"] { opacity: 1; }
    .lib-thumb {
      position: relative; display: grid; place-items: center; width: 100%; aspect-ratio: 16 / 10;
      background: #0f172a; overflow: hidden; color: #e2e8f0;
    }
    .lib-thumb.image { background: repeating-conic-gradient(#f1f5f9 0% 25%, #e2e8f0 0% 50%) 50% / 18px 18px; }
    .lib-thumb.video-ready { background: linear-gradient(135deg, #1e293b, #334155); }
    .lib-thumb.video-ready::before {
      content: "▶"; width: 44px; height: 44px; border-radius: 50%; display: grid; place-items: center;
      background: rgba(255, 255, 255, .16); color: #fff; font-size: 16px; padding-left: 3px;
    }
    .lib-thumb.video-ready .lib-play { display: none; }
    .lib-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .lib-thumb.image img { object-fit: contain; }
    .lib-placeholder { display: grid; place-items: center; gap: 6px; font-size: 12px; font-weight: 600; color: #94a3b8; }
    .lib-placeholder .glyph { font-size: 24px; line-height: 1; }
    .lib-placeholder.failed { color: #fca5a5; }
    .lib-play {
      position: absolute; right: 8px; bottom: 8px; width: 28px; height: 28px; border-radius: 50%;
      display: grid; place-items: center; font-size: 11px; background: rgba(15, 23, 42, .68); color: #fff;
      padding-left: 2px; pointer-events: none;
    }
    .lib-spinner {
      width: 22px; height: 22px; border-radius: 50%; border: 2.5px solid rgba(148, 163, 184, .35);
      border-top-color: #60a5fa; animation: spin .8s linear infinite; display: inline-block;
    }
    .lib-info { display: grid; gap: 6px; padding: 10px 11px 11px; min-width: 0; }
    .lib-badges { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
    .lib-time { margin-left: auto; font-size: 11px; color: var(--aiv-muted); white-space: nowrap; }
    .lib-prompt {
      font-size: 13px; font-weight: 600; line-height: 1.45; color: var(--text, #1e293b);
      display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word;
    }
    .lib-meta { font-size: 11.5px; color: var(--aiv-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .lib-empty { grid-column: 1 / -1; display: grid; justify-items: center; gap: 6px; text-align: center; padding: 34px 12px; color: var(--aiv-muted); font-size: 13.5px; }
    .lib-empty .glyph { font-size: 26px; opacity: .55; }
    .empty { color: var(--aiv-muted); font-size: 13.5px; padding: 10px 2px; }
  `;

  var UPLOAD_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4"/><path d="M8 8l4-4 4 4"/><path d="M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2"/></svg>';
  var SPARK_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.5l2.2 6.1 6.3 1.9-6.3 1.9L12 18.5l-2.2-6.1L3.5 10.5l6.3-1.9L12 2.5z"/></svg>';

  var TEMPLATE = `
    <style>${CSS}</style>
    <div class="wrap">
      <div id="login-msg" class="notice err" hidden>请先登录后再使用 AI 创作。<a href="/">返回登录</a></div>
      <div id="main" class="layout">
        <section class="card composer" aria-label="创作设置">
          <header class="hero">
            <div class="hero-icon">${SPARK_ICON}</div>
            <div>
              <h3 class="hero-title">AI 创作工作台</h3>
              <p class="hero-sub">文生视频、图生视频与 AI 图片，一次完成；结果自动添加“AI 生成”标识。</p>
            </div>
          </header>
          <div class="tabs" role="tablist" aria-label="创作类型">
            <button type="button" class="tab" role="tab" data-mode="text" aria-selected="true">文生视频</button>
            <button type="button" class="tab" role="tab" data-mode="image2video" aria-selected="false">图生视频</button>
            <button type="button" class="tab" role="tab" data-mode="image" aria-selected="false">图片生成</button>
          </div>
          <div class="field">
            <label for="model">模型</label>
            <select id="model"></select>
            <div id="model-hint" class="hint"></div>
          </div>
          <div id="upload-field" class="field" hidden>
            <div class="label-row">
              <span class="field-label" id="upload-label">参考图片</span>
              <span id="upload-req" class="hint">必填</span>
            </div>
            <div id="dropzone" class="dropzone" tabindex="0" role="button" aria-label="上传参考图片">
              <input id="file" type="file" accept="image/png,image/jpeg,image/webp" hidden>
              <div id="dz-empty" class="dz-empty">
                <span class="dz-icon">${UPLOAD_ICON}</span>
                <span class="dz-tip">点击或拖拽图片到这里</span>
                <span class="hint">支持 PNG / JPEG / WebP，最大 10MB，也可直接粘贴截图</span>
              </div>
              <div id="dz-preview" class="dz-preview" hidden>
                <img id="upload-thumb" alt="参考图片预览">
                <div class="dz-meta">
                  <span class="name" id="upload-name"></span>
                  <span class="hint" id="upload-tip">将作为视频首帧参考</span>
                  <button type="button" id="upload-remove" class="link-btn">移除图片</button>
                </div>
              </div>
              <div id="dz-loading" class="dz-loading" hidden>正在上传图片…</div>
            </div>
          </div>
          <div id="tweak-note" class="notice info" hidden>
            <span id="tweak-text"></span>
            <button type="button" id="tweak-exit" class="link-btn">退出修改</button>
          </div>
          <div class="field">
            <div class="label-row">
              <label for="prompt">提示词</label>
              <span id="prompt-hint" class="hint"></span>
            </div>
            <textarea id="prompt" placeholder="描述你想生成的画面…"></textarea>
            <div id="idea-chips" class="chips" aria-label="灵感示例"></div>
          </div>
          <div class="params">
            <div class="field" id="duration-field">
              <span class="field-label">时长</span>
              <div class="chips" id="duration-chips" role="group" aria-label="时长"></div>
              <div id="custom-duration-wrap" class="custom-dur" hidden>
                <input id="custom-duration" type="number" step="1" inputmode="numeric" placeholder="整数秒" aria-label="自定义时长（秒）">
                <span class="hint" id="custom-duration-unit">秒</span>
              </div>
            </div>
            <div class="field" id="resolution-field">
              <span class="field-label">分辨率</span>
              <div class="chips" id="resolution-chips" role="group" aria-label="分辨率"></div>
            </div>
            <div class="field" id="size-field" hidden>
              <span class="field-label">图片尺寸</span>
              <div class="chips" id="size-chips" role="group" aria-label="图片尺寸"></div>
            </div>
          </div>
          <div class="actions">
            <button id="submit" class="primary" type="button"><span id="submit-label">生成视频</span></button>
            <span id="quota-note" class="hint">按 Ctrl / ⌘ + Enter 快速提交</span>
          </div>
          <div id="form-error" class="notice err" hidden></div>
        </section>
        <section id="current" class="card result" aria-live="polite">
          <div id="current-body"></div>
        </section>
      </div>
      <section class="card library-card" aria-label="作品库">
        <div class="lib-head">
          <div class="lib-title">
            <h3>作品库</h3>
            <span id="library-summary" class="hint"></span>
          </div>
          <div class="lib-actions">
            <button id="refresh-history" class="btn ghost sm" type="button">刷新</button>
            <button id="clear-failed" class="btn ghost sm danger" type="button">清空失败</button>
            <button id="clear-scope" class="btn ghost sm danger" type="button" hidden>清空当前筛选</button>
          </div>
        </div>
        <div id="confirm-bar" class="confirm-bar" role="alertdialog" aria-labelledby="confirm-text" hidden>
          <span id="confirm-text"></span>
          <span class="confirm-actions">
            <button id="confirm-clear" class="btn danger solid sm" type="button">确认清空</button>
            <button id="confirm-cancel" class="btn ghost sm" type="button">取消</button>
          </span>
        </div>
        <div id="library-msg" class="notice ok" hidden></div>
        <div class="lib-toolbar">
          <div class="seg" id="library-kind" role="tablist" aria-label="作品类型">
            <button type="button" class="seg-btn" role="tab" data-kind="all" data-label="全部" aria-pressed="true">全部</button>
            <button type="button" class="seg-btn" role="tab" data-kind="video" data-label="视频库" aria-pressed="false">视频库</button>
            <button type="button" class="seg-btn" role="tab" data-kind="image" data-label="图片库" aria-pressed="false">图片库</button>
          </div>
          <div class="chips" id="library-status" role="group" aria-label="任务状态">
            <button type="button" class="chip" data-status="all" data-label="全部" aria-pressed="true">全部</button>
            <button type="button" class="chip" data-status="succeeded" data-label="已完成" aria-pressed="false">已完成</button>
            <button type="button" class="chip" data-status="active" data-label="进行中" aria-pressed="false">进行中</button>
            <button type="button" class="chip" data-status="failed" data-label="失败" aria-pressed="false">失败</button>
          </div>
        </div>
        <div id="history" class="lib-grid"><div class="empty">正在加载…</div></div>
      </section>
    </div>
    </div>
  `;

  function AiVideoStudio() {
    var self = Reflect.construct(HTMLElement, [], AiVideoStudio);
    self.attachShadow({ mode: 'open' });
    self.shadowRoot.innerHTML = TEMPLATE;
    self._state = {
      models: [], mode: 'text', current: null, history: [],
      es: null, pollTimer: null, loading: false,
      duration: null, durationMode: 'preset', customDuration: '',
      resolution: '', size: '',
      upload: null, uploading: false, uploadSeq: 0,
      libraryKind: 'all', libraryStatus: 'all', confirmClear: null, clearing: false,
      libraryMsgTimer: null, tweaking: null, tweakBusy: false,
    };
    return self;
  }
  AiVideoStudio.prototype = Object.create(HTMLElement.prototype);
  AiVideoStudio.prototype.constructor = AiVideoStudio;
  Object.setPrototypeOf(AiVideoStudio, HTMLElement);

  AiVideoStudio.observedAttributes = ['api-base', 'history-limit', 'default-model'];

  AiVideoStudio.prototype.$ = function (sel) { return this.shadowRoot.querySelector(sel); };

  AiVideoStudio.prototype.apiBase = function () {
    return (this.getAttribute('api-base') || '/api/ai-video').replace(/\/+$/, '');
  };

  AiVideoStudio.prototype.connectedCallback = function () {
    var self = this;
    if (this._bound) return;
    this._bound = true;

    this.shadowRoot.querySelector('.tabs').addEventListener('click', function (e) {
      var tab = e.target.closest('[data-mode]');
      if (tab) { self.cancelTweak(); self.setMode(tab.getAttribute('data-mode')); }
    });
    this.$('#model').addEventListener('change', function () { self.applyModelProfile(); });
    this.$('#tweak-exit').addEventListener('click', function () { self.cancelTweak(); });
    this.$('#prompt').addEventListener('input', function () { self.updatePromptHint(); });
    this.$('#prompt').addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); self.submit(); }
    });
    this.$('#submit').addEventListener('click', function () { self.submit(); });
    this.$('#refresh-history').addEventListener('click', function () { self.loadHistory(); });
    this.$('#idea-chips').addEventListener('click', function (e) {
      var chip = e.target.closest('[data-idea]');
      if (!chip) return;
      self.$('#prompt').value = chip.getAttribute('data-idea');
      self.$('#prompt').focus();
      self.updatePromptHint();
    });

    // 上传区域：点击 / 键盘 / 拖拽 / 粘贴
    var dz = this.$('#dropzone');
    dz.addEventListener('click', function (e) {
      if (e.target.closest('#upload-remove')) return;
      if (!self._state.uploading) self.$('#file').click();
    });
    dz.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!self._state.uploading) self.$('#file').click(); }
    });
    ['dragenter', 'dragover'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); dz.classList.add('drag'); });
    });
    ['dragleave', 'dragend'].forEach(function (ev) {
      dz.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); dz.classList.remove('drag'); });
    });
    dz.addEventListener('drop', function (e) {
      e.preventDefault(); e.stopPropagation(); dz.classList.remove('drag');
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) self.handleFile(file);
    });
    this.$('#file').addEventListener('change', function (e) {
      var file = e.target && e.target.files && e.target.files[0];
      if (file) self.handleFile(file);
      e.target.value = '';
    });
    this.$('#upload-remove').addEventListener('click', function (e) { e.stopPropagation(); self.clearUpload(); });
    this.shadowRoot.addEventListener('paste', function (e) {
      var field = self.$('#upload-field');
      if (field.hidden) return;
      var items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
      for (var i = 0; i < items.length; i++) {
        if (items[i].kind === 'file' && /^image\//.test(items[i].type)) {
          var f = items[i].getAsFile();
          if (f) { e.preventDefault(); self.handleFile(f); return; }
        }
      }
    });

    this.$('#history').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-task-id]');
      if (btn) self.selectTask(btn.getAttribute('data-task-id'));
    });
    this.$('#library-kind').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-kind]');
      if (!btn) return;
      self._state.libraryKind = btn.getAttribute('data-kind');
      self._state.confirmClear = null;
      self.renderHistory();
    });
    this.$('#library-status').addEventListener('click', function (e) {
      var btn = e.target.closest('[data-status]');
      if (!btn) return;
      self._state.libraryStatus = btn.getAttribute('data-status');
      self._state.confirmClear = null;
      self.renderHistory();
    });
    this.$('#clear-failed').addEventListener('click', function () { self.requestClear('failed'); });
    this.$('#clear-scope').addEventListener('click', function () { self.requestClear('scope'); });
    this.$('#confirm-cancel').addEventListener('click', function () {
      self._state.confirmClear = null;
      self.renderHistory();
    });
    this.$('#confirm-clear').addEventListener('click', function () {
      var target = self._state.confirmClear;
      if (target) self.clearTasks(target);
    });
    this.$('#current-body').addEventListener('click', function (e) {
      var act = e.target.closest('[data-act]');
      if (!act || !self._state.current) return;
      if (act.getAttribute('data-act') === 'retry') self.submit(self._state.current);
      else if (act.getAttribute('data-act') === 'reuse') self.reuseTask(self._state.current);
      else if (act.getAttribute('data-act') === 'tweak') self.tweakTask(self._state.current);
    });

    this.loadModels().then(function () { return self.loadHistory(); });
  };

  AiVideoStudio.prototype.disconnectedCallback = function () {
    this.stopWatching();
    this.releaseUploadPreview();
  };

  // 供 SPA 视图进入/离开时调用：进入时恢复界面并刷新数据，离开时停止进度订阅。
  AiVideoStudio.prototype.enter = function () {
    this.$('#login-msg').hidden = true;
    this.$('#main').hidden = false;
    var self = this;
    var ready = this._state.models.length ? Promise.resolve() : this.loadModels();
    ready.then(function () { return self.loadHistory(); }).then(function () {
      if (self._state.current && !TERMINAL[self._state.current.status] && !self._state.es && !self._state.pollTimer) {
        self.watchTask(self._state.current.id);
      }
    });
  };

  AiVideoStudio.prototype.leave = function () {
    this.stopWatching();
  };

  AiVideoStudio.prototype.api = async function (path, options) {
    var opts = options || {};
    var headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    if (opts.body !== undefined || (opts.method && opts.method !== 'GET')) {
      if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
      headers['X-Requested-With'] = 'ai-video';
    }
    var res = await fetch(this.apiBase() + path, {
      method: opts.method || 'GET',
      headers: headers,
      credentials: 'same-origin',
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    var data = {};
    try { data = await res.json(); } catch (e) { data = {}; }
    if (!res.ok) {
      var err = new Error(data.error || ('请求失败（HTTP ' + res.status + '）'));
      err.status = res.status;
      err.code = data.code || '';
      throw err;
    }
    return data;
  };

  AiVideoStudio.prototype.showFormError = function (msg) {
    var el = this.$('#form-error');
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = msg;
  };

  AiVideoStudio.prototype.showLogin = function () {
    this.$('#login-msg').hidden = false;
    this.$('#main').hidden = true;
  };

  AiVideoStudio.prototype.modelsForMode = function (mode) {
    return groupModelsByMode(this._state.models)[mode || this._state.mode] || [];
  };

  AiVideoStudio.prototype.currentProfile = function () {
    var id = this.$('#model').value;
    return this._state.models.find(function (m) { return m.id === id; }) || null;
  };

  AiVideoStudio.prototype.loadModels = async function () {
    try {
      var data = await this.api('/models');
      this._state.models = data.models || [];
      var groups = groupModelsByMode(this._state.models);
      var tabs = this.shadowRoot.querySelectorAll('.tab');
      tabs.forEach(function (tab) {
        tab.hidden = !groups[tab.getAttribute('data-mode')].length;
      });
      var wanted = this.getAttribute('default-model') || data.defaultModel || '';
      var wantedModel = this._state.models.find(function (m) { return m.id === wanted; });
      var initialMode = wantedModel ? modeForProfile(wantedModel) : 'text';
      if (!groups[initialMode].length) {
        initialMode = ['text', 'image2video', 'image'].find(function (m) { return groups[m].length; }) || 'text';
      }
      this.setMode(initialMode, wantedModel ? wanted : '');
    } catch (e) {
      if (e.status === 401) this.showLogin();
      else this.showFormError('加载模型失败：' + e.message);
    }
  };

  AiVideoStudio.prototype.setMode = function (mode, preferredModel) {
    if (!this.modelsForMode(mode).length) return;
    this._state.mode = mode;
    this.shadowRoot.querySelectorAll('.tab').forEach(function (tab) {
      var on = tab.getAttribute('data-mode') === mode;
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    var select = this.$('#model');
    var prev = preferredModel || select.value;
    var list = this.modelsForMode(mode);
    select.innerHTML = '';
    list.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label || m.id;
      select.appendChild(opt);
    });
    if (prev && list.some(function (m) { return m.id === prev; })) select.value = prev;
    else select.value = list[0].id;
    this._state.duration = null;
    this._state.durationMode = 'preset';
    this._state.resolution = '';
    this._state.size = '';
    this.applyModelProfile();
  };

  AiVideoStudio.prototype.applyModelProfile = function () {
    var profile = this.currentProfile();
    if (!profile) return;
    var self = this;
    var st = this._state;
    var isImage = profile.kind === 'image';

    // 参数区显隐
    this.$('#duration-field').hidden = isImage;
    this.$('#resolution-field').hidden = isImage;
    this.$('#size-field').hidden = !isImage;

    // 时长
    if (!isImage) {
      if (st.duration === null || st.duration === undefined || st.duration === '') {
        st.duration = profile.defaultDuration;
        st.durationMode = 'preset';
      }
      if (st.durationMode !== 'custom' && profile.durations.indexOf(Number(st.duration)) === -1) {
        st.duration = profile.defaultDuration;
      }
      this.renderDurationChips(profile);
      var wrap = this.$('#custom-duration-wrap');
      wrap.hidden = st.durationMode !== 'custom';
      if (!profile.allowCustomDuration) { st.durationMode = 'preset'; wrap.hidden = true; }
      var input = this.$('#custom-duration');
      input.min = String(profile.minDuration);
      input.max = String(profile.maxDuration);
      input.placeholder = profile.minDuration + '–' + profile.maxDuration;
      input.value = st.customDuration || '';
      this.$('#custom-duration-unit').textContent = '秒（' + profile.minDuration + '–' + profile.maxDuration + ' 的整数）';

      // 分辨率
      if (profile.resolutions.indexOf(st.resolution) === -1) st.resolution = profile.defaultResolution;
      this.renderResolution(profile);
    } else {
      if (profile.sizes.indexOf(st.size) === -1) st.size = profile.defaultSize || profile.sizes[0];
      this.renderSize(profile);
    }

    this.updateModelHint(profile);
    this.renderIdeas();
    this.updatePromptHint();
    this.renderUpload(profile);
    this.renderTweakNote(profile);
    this.updateSubmitState();
  };

  AiVideoStudio.prototype.renderDurationChips = function (profile) {
    var self = this;
    var st = this._state;
    var host = this.$('#duration-chips');
    host.innerHTML = '';
    var addChip = function (label, active, onClick, title) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = label;
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
      if (title) b.title = title;
      b.addEventListener('click', onClick);
      host.appendChild(b);
    };
    profile.durations.forEach(function (d) {
      addChip(d + ' 秒', st.durationMode === 'preset' && Number(st.duration) === d, function () {
        st.duration = d; st.durationMode = 'preset';
        self.renderDurationChips(profile);
        self.$('#custom-duration-wrap').hidden = true;
      });
    });
    if (profile.allowCustomDuration) {
      addChip('自定义', st.durationMode === 'custom', function () {
        st.durationMode = 'custom';
        self.renderDurationChips(profile);
        var wrap = self.$('#custom-duration-wrap');
        wrap.hidden = false;
        var input = self.$('#custom-duration');
        if (!input.value) input.value = st.duration || profile.defaultDuration;
        st.customDuration = input.value;
        input.focus();
      }, profile.minDuration + '–' + profile.maxDuration + ' 秒之间的整数');
    }
  };

  AiVideoStudio.prototype.renderChoiceChips = function (selector, values, selected, onPick) {
    var host = this.$(selector);
    host.innerHTML = '';
    values.forEach(function (v) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = v;
      b.setAttribute('aria-pressed', String(v === selected));
      b.addEventListener('click', function () { onPick(v); });
      host.appendChild(b);
    });
  };

  AiVideoStudio.prototype.renderResolution = function (profile) {
    var self = this;
    this.renderChoiceChips('#resolution-chips', profile.resolutions, this._state.resolution, function (v) {
      self._state.resolution = v;
      self.renderResolution(profile);
    });
  };

  AiVideoStudio.prototype.renderSize = function (profile) {
    var self = this;
    this.renderChoiceChips('#size-chips', profile.sizes, this._state.size, function (v) {
      self._state.size = v;
      self.renderSize(profile);
    });
  };

  AiVideoStudio.prototype.updateModelHint = function (profile) {
    var parts = [];
    if (profile.kind === 'image') {
      parts.push('图片生成');
      if (profile.supportsImage) parts.push('可附参考图/垫图');
      parts.push(profile.sizes.join(' / '));
    } else {
      parts.push(profile.requiresImage ? '图生视频 · 需要参考图' : (profile.supportsImage ? '文生视频 · 可附参考图' : '文生视频'));
      if (profile.allowCustomDuration) parts.push(profile.minDuration + '–' + profile.maxDuration + ' 秒自定义');
      parts.push('分辨率 ' + profile.resolutions.join(' / '));
    }
    this.$('#model-hint').textContent = parts.join(' · ');
  };

  AiVideoStudio.prototype.renderIdeas = function () {
    var host = this.$('#idea-chips');
    var ideas = IDEAS[this._state.mode] || IDEAS.text;
    host.innerHTML = '';
    ideas.forEach(function (text) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'idea-chip';
      b.setAttribute('data-idea', text);
      b.textContent = text;
      b.title = text;
      host.appendChild(b);
    });
  };

  AiVideoStudio.prototype.updatePromptHint = function () {
    var profile = this.currentProfile();
    var text = this.$('#prompt').value.trim();
    var hint = this.$('#prompt-hint');
    if (!profile) { hint.textContent = ''; return; }
    var len = Array.from(text).length;
    hint.textContent = len + ' / ' + profile.maxPromptLength + ' 字符';
    hint.classList.toggle('over', len > profile.maxPromptLength);
  };

  AiVideoStudio.prototype.updateSubmitState = function () {
    var st = this._state;
    var busy = st.loading || st.uploading;
    this.$('#submit').disabled = busy;
    var label = this.$('#submit-label');
    var base = st.mode === 'image' ? '生成图片' : '生成视频';
    label.innerHTML = '';
    if (st.loading) {
      var sp = document.createElement('span');
      sp.className = 'spinner';
      label.appendChild(sp);
      label.appendChild(document.createTextNode(' 提交中…'));
    } else if (st.uploading) {
      var sp2 = document.createElement('span');
      sp2.className = 'spinner';
      label.appendChild(sp2);
      label.appendChild(document.createTextNode(' 图片上传中…'));
    } else {
      label.textContent = base;
    }
  };

  // ---- 参考图片上传 ----
  AiVideoStudio.prototype.releaseUploadPreview = function () {
    var up = this._state.upload;
    if (up && up.previewUrl && /^blob:/.test(up.previewUrl)) {
      try { URL.revokeObjectURL(up.previewUrl); } catch (e) { /* 忽略 */ }
    }
  };

  AiVideoStudio.prototype.clearUpload = function () {
    this._state.uploadSeq++;
    this.releaseUploadPreview();
    this._state.upload = null;
    this._state.uploading = false;
    if (this._state.tweaking) { this._state.tweaking = null; this.renderTweakNote(); }
    this.showFormError('');
    this.renderUpload();
    this.updateSubmitState();
  };

  AiVideoStudio.prototype.renderUpload = function (profileArg) {
    var profile = profileArg || this.currentProfile();
    var field = this.$('#upload-field');
    var supports = !!(profile && profile.supportsImage);
    field.hidden = !supports;
    if (!supports) return;
    var up = this._state.upload;
    var isImage = profile.kind === 'image';
    this.$('#upload-label').textContent = isImage ? '参考图片（垫图）' : '参考图片';
    this.$('#upload-req').textContent = profile.requiresImage ? '必填' : '可选';
    this.$('#upload-req').hidden = false;
    this.$('#dz-empty').hidden = !!up;
    this.$('#dz-preview').hidden = !up;
    this.$('#dz-loading').hidden = !(up && !up.id);
    var emptyTip = this.$('#dz-empty').querySelector('.dz-tip');
    var emptyHint = this.$('#dz-empty').querySelector('.hint');
    if (emptyTip) emptyTip.textContent = isImage ? '点击或拖拽参考图到这里' : (profile.requiresImage ? '上传一张图片作为视频首帧' : '点击或拖拽图片到这里（可选首帧参考）');
    if (emptyHint) emptyHint.textContent = profile.requiresImage
      ? '支持 PNG / JPEG / WebP，最大 10MB，也可直接粘贴截图'
      : (isImage ? '上传后将基于这张图片修改或生成，支持 PNG / JPEG / WebP，最大 10MB' : '支持 PNG / JPEG / WebP，最大 10MB，也可直接粘贴截图');
    if (up) {
      this.$('#upload-thumb').src = up.previewUrl || '';
      this.$('#upload-name').textContent = up.name + ' · ' + formatBytes(up.size);
      this.$('#upload-tip').textContent = up.id
        ? (isImage ? '图片已就绪，将作为参考图进行生成' : (profile.requiresImage ? '图片已就绪，将作为视频首帧生成' : '图片已就绪，将作为首帧参考生成视频'))
        : '正在上传并校验图片…';
    }
  };

  AiVideoStudio.prototype.handleFile = async function (file) {
    var err = validateUploadFile(file);
    if (err) { this.showFormError(err); return; }
    this.showFormError('');
    if (this._state.tweaking) { this._state.tweaking = null; this.renderTweakNote(); }
    var seq = ++this._state.uploadSeq;
    this.releaseUploadPreview();
    var previewUrl = '';
    try { previewUrl = URL.createObjectURL(file); } catch (e) { previewUrl = ''; }
    this._state.upload = { id: '', name: file.name || '剪贴板图片', size: file.size, previewUrl: previewUrl };
    this._state.uploading = true;
    this.renderUpload();
    this.updateSubmitState();
    try {
      var res = await fetch(this.apiBase() + '/uploads', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'X-Requested-With': 'ai-video',
          'Content-Type': file.type || 'application/octet-stream',
        },
        credentials: 'same-origin',
        body: file,
      });
      var data = {};
      try { data = await res.json(); } catch (e) { data = {}; }
      if (seq !== this._state.uploadSeq) return;
      if (!res.ok) {
        var error = new Error(data.error || ('上传失败（HTTP ' + res.status + '）'));
        error.status = res.status;
        error.code = data.code || '';
        throw error;
      }
      if (!data.upload || !data.upload.id) throw new Error('上传返回数据不完整');
      this._state.upload.id = data.upload.id;
      this._state.uploading = false;
      this.renderUpload();
      this.updateSubmitState();
    } catch (e) {
      if (seq !== this._state.uploadSeq) return;
      this._state.uploading = false;
      this.clearUpload();
      if (e.status === 401) this.showLogin();
      else this.showFormError('图片上传失败：' + (e.message || '请重试'));
    }
  };

  // ---- 提交 ----
  AiVideoStudio.prototype.resolveDuration = function (profile) {
    var st = this._state;
    if (st.durationMode === 'custom') {
      var raw = String(st.customDuration == null ? '' : st.customDuration).trim();
      var n = Number(raw);
      if (raw === '' || !Number.isInteger(n) || n < profile.minDuration || n > profile.maxDuration) {
        throw new Error('自定义时长请输入 ' + profile.minDuration + '–' + profile.maxDuration + ' 秒之间的整数');
      }
      return n;
    }
    return Number(st.duration);
  };

  AiVideoStudio.prototype.submit = async function (retryOf) {
    var st = this._state;
    if (st.loading || st.uploading) return;
    var profile;
    var payload;
    try {
      if (retryOf) {
        profile = this._state.models.find(function (m) { return m.id === retryOf.model; }) || null;
        if (!profile) throw new Error('该任务使用的模型当前不可用');
        if (retryOf.kind === 'image' || isImageTask(retryOf)) {
          payload = buildTaskPayload({ kind: 'image', model: profile.id, prompt: retryOf.prompt, size: retryOf.resolution, imageId: retryOf.imageId || '' });
        } else {
          payload = buildTaskPayload({
            kind: 'video', model: profile.id, prompt: retryOf.prompt,
            duration: retryOf.duration, resolution: retryOf.resolution, imageId: retryOf.imageId || '',
          });
          if (profile.requiresImage && !payload.image_id) {
            throw new Error('该任务需要参考图片，请在“图生视频”中重新上传图片后提交');
          }
        }
      } else {
        profile = this.currentProfile();
        if (!profile) throw new Error('请先选择模型');
        var prompt = this.$('#prompt').value.trim();
        if (!prompt) throw new Error('请填写提示词');
        if (Array.from(prompt).length > profile.maxPromptLength) throw new Error('提示词不能超过 ' + profile.maxPromptLength + ' 个字符');
        if (profile.kind === 'image') {
          var imgUpload = profile.supportsImage ? st.upload : null;
          if (profile.requiresImage && (!imgUpload || !imgUpload.id)) {
            throw new Error(imgUpload && !imgUpload.id ? '参考图片仍在上传，请稍候' : '该模型需要先上传一张参考图片');
          }
          payload = buildTaskPayload({
            kind: 'image', model: profile.id, prompt: prompt,
            size: st.size || profile.defaultSize,
            imageId: imgUpload && imgUpload.id ? imgUpload.id : '',
          });
        } else {
          var duration = this.resolveDuration(profile);
          var supportsImage = !!profile.supportsImage;
          var upload = supportsImage ? st.upload : null;
          if (profile.requiresImage && (!upload || !upload.id)) {
            throw new Error(upload && !upload.id ? '参考图片仍在上传，请稍候' : '该模型需要先上传一张参考图片');
          }
          payload = buildTaskPayload({
            kind: 'video', model: profile.id, prompt: prompt,
            duration: duration, resolution: st.resolution || profile.defaultResolution,
            imageId: upload && upload.id ? upload.id : '',
          });
        }
      }
    } catch (e) {
      this.showFormError(e.message || '参数有误');
      return;
    }

    st.loading = true;
    this.updateSubmitState();
    this.showFormError('');
    try {
      var data = await this.api('/tasks', { method: 'POST', body: payload });
      st.current = data.task;
      if (!st.history.some(function (t) { return t.id === data.task.id; })) st.history.unshift(data.task);
      this.renderCurrent();
      this.renderHistory();
      this.watchTask(data.task.id);
      this.dispatchEvent(new CustomEvent('ai-video-task', { detail: data.task, bubbles: true }));
      if (typeof this.$('#current').scrollIntoView === 'function' && typeof window !== 'undefined' && window.innerWidth < 900) {
        try { this.$('#current').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (e) { /* 忽略 */ }
      }
    } catch (e) {
      if (e.status === 401) this.showLogin();
      else this.showFormError(e.message || '提交失败');
    } finally {
      st.loading = false;
      this.updateSubmitState();
    }
  };

  AiVideoStudio.prototype.applyTaskParams = function (task, profile) {
    var mode = modeForProfile(profile);
    this.setMode(mode, profile.id);
    this.$('#prompt').value = task.prompt || '';
    var st = this._state;
    if (mode === 'image') {
      if (profile.sizes.indexOf(task.resolution) !== -1) st.size = task.resolution;
      this.renderSize(profile);
    } else {
      if (profile.durations.indexOf(Number(task.duration)) !== -1) {
        st.duration = Number(task.duration);
        st.durationMode = 'preset';
      } else if (profile.allowCustomDuration && Number(task.duration) >= profile.minDuration && Number(task.duration) <= profile.maxDuration) {
        st.durationMode = 'custom';
        st.customDuration = String(task.duration);
      }
      if (profile.resolutions.indexOf(task.resolution) !== -1) st.resolution = task.resolution;
      this.renderDurationChips(profile);
      this.$('#custom-duration-wrap').hidden = st.durationMode !== 'custom';
      this.$('#custom-duration').value = st.customDuration || '';
      this.renderResolution(profile);
    }
    this.updatePromptHint();
    return mode;
  };

  AiVideoStudio.prototype.reuseTask = function (task) {
    if (!task) return;
    var profile = this._state.models.find(function (m) { return m.id === task.model; });
    if (!profile) { this.showFormError('该任务使用的模型当前不可用'); return; }
    this.cancelTweak();
    this.showFormError('');
    this.applyTaskParams(task, profile);
    if (task.hasImage) {
      this.clearUpload();
      this.showFormError(profile.kind === 'image'
        ? '已复用提示词与参数；如需基于原参考图生成，请重新上传参考图片。'
        : '已复用提示词与参数；如需继续使用参考图，请重新上传。');
    }
    this.$('#prompt').focus();
  };

  // “修改此视频”：提取已生成视频的首帧作为参考图，恢复原提示词与参数，便于反复迭代。
  AiVideoStudio.prototype.renderTweakNote = function (profileArg) {
    var note = this.$('#tweak-note');
    var tw = this._state.tweaking;
    if (!note) return;
    if (!tw) { note.hidden = true; return; }
    var profile = profileArg || this.currentProfile();
    note.hidden = false;
    var msg;
    if (!profile || profile.kind === 'image' || !profile.supportsImage) {
      msg = '当前模型不支持参考图片，请切换到支持参考图片的视频模型后再生成修改后的视频。';
    } else {
      msg = '正在修改视频（' + formatTime(tw.createdAt) + '）：已提取该视频首帧作为参考画面。请在提示词中补充想改的地方（例如“改成黄昏”“镜头拉近”），再点击生成；新视频仍可继续这样修改。';
    }
    this.$('#tweak-text').textContent = msg;
  };

  AiVideoStudio.prototype.cancelTweak = function () {
    if (!this._state.tweaking) return;
    this._state.tweaking = null;
    this.renderTweakNote();
    if (this._state.upload && this._state.upload.fromTweak) this.clearUpload();
  };

  AiVideoStudio.prototype.tweakTask = async function (task) {
    if (!task || task.kind === 'image' || isImageTask(task)) { this.showFormError('只有视频支持修改'); return; }
    if (this._state.tweakBusy) return;
    var profile = this._state.models.find(function (m) { return m.id === task.model; });
    if (!profile) { this.showFormError('该任务使用的模型当前不可用'); return; }
    if (!profile.supportsImage) { this.showFormError('当前模型不支持参考图片，请更换其他视频模型后再修改'); return; }
    var st = this._state;
    st.tweakBusy = true;
    this.showFormError('');
    try {
      var data = await this.api('/tasks/' + encodeURIComponent(task.id) + '/frame', { method: 'POST', body: {} });
      if (!data || !data.upload || !data.upload.id) throw new Error('未获取到视频画面');
      st.uploadSeq++;
      this.releaseUploadPreview();
      st.upload = {
        id: data.upload.id,
        name: '视频画面（' + formatTime(task.createdAt) + '）',
        size: data.upload.bytes || 0,
        previewUrl: data.previewUrl || '',
        fromTweak: true,
      };
      st.uploading = false;
      st.tweaking = { id: task.id, createdAt: task.createdAt };
      this.applyTaskParams(task, profile);
      this.renderTweakNote(profile);
      this.renderUpload(profile);
      this.updateSubmitState();
      var promptEl = this.$('#prompt');
      var end = promptEl.value.length;
      try { promptEl.focus(); promptEl.setSelectionRange(end, end); } catch (e) { /* 忽略 */ }
      if (typeof promptEl.scrollIntoView === 'function' && typeof window !== 'undefined') {
        try { promptEl.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { /* 忽略 */ }
      }
    } catch (e) {
      if (e.status === 401) this.showLogin();
      else this.showFormError('提取视频画面失败：' + (e.message || '请重试'));
    } finally {
      st.tweakBusy = false;
    }
  };

  // ---- 进度订阅与历史 ----
  AiVideoStudio.prototype.stopWatching = function () {
    if (this._state.es) { try { this._state.es.close(); } catch (e) {} this._state.es = null; }
    if (this._state.pollTimer) { clearInterval(this._state.pollTimer); this._state.pollTimer = null; }
  };

  AiVideoStudio.prototype.isViewing = function (id) {
    return !!(this._state.current && this._state.current.id === id);
  };

  AiVideoStudio.prototype.onTaskUpdate = function (task) {
    if (this.isViewing(task.id)) {
      this._state.current = task;
      this.renderCurrent();
    }
    var idx = this._state.history.findIndex(function (t) { return t.id === task.id; });
    if (idx >= 0) this._state.history[idx] = task;
    else this._state.history.unshift(task);
    this.renderHistory();
    if (TERMINAL[task.status]) {
      this.stopWatching();
      if (task.id === (this._state.current && this._state.current.id)) {
        this.loadHistory();
        this.dispatchEvent(new CustomEvent('ai-video-done', { detail: task, bubbles: true }));
      }
    }
  };

  // 进度订阅：优先 SSE，断线/不支持时自动降级为轮询
  AiVideoStudio.prototype.watchTask = function (id) {
    var self = this;
    this.stopWatching();
    if (typeof EventSource !== 'undefined') {
      try {
        var es = new EventSource(this.apiBase() + '/tasks/' + encodeURIComponent(id) + '/events', { withCredentials: true });
        this._state.es = es;
        es.addEventListener('task', function (ev) {
          try { self.onTaskUpdate(JSON.parse(ev.data)); } catch (e) {}
        });
        es.onerror = function () {
          if (self._state.es === es) { try { es.close(); } catch (e) {} self._state.es = null; }
          self.startPolling(id);
        };
        return;
      } catch (e) { /* 降级轮询 */ }
    }
    this.startPolling(id);
  };

  AiVideoStudio.prototype.startPolling = function (id) {
    var self = this;
    if (this._state.pollTimer) clearInterval(this._state.pollTimer);
    var poll = async function () {
      try {
        var data = await self.api('/tasks/' + encodeURIComponent(id));
        self.onTaskUpdate(data.task);
      } catch (e) {
        if (e.status === 401) { self.stopWatching(); self.showLogin(); }
      }
    };
    poll();
    this._state.pollTimer = setInterval(poll, 2000);
  };

  AiVideoStudio.prototype.scrollToCurrent = function () {
    var el = this.$('#current');
    if (!el || typeof el.scrollIntoView !== 'function') return;
    try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* 忽略 */ }
  };

  AiVideoStudio.prototype.selectTask = async function (id) {
    try {
      var data = await this.api('/tasks/' + encodeURIComponent(id));
      this._state.current = data.task;
      this._autoplayCurrent = true;
      this.renderCurrent();
      if (!TERMINAL[data.task.status]) this.watchTask(id);
      else this.stopWatching();
      this.renderHistory();
      this.scrollToCurrent();
    } catch (e) {
      this.showFormError(e.message || '加载任务失败');
    }
  };

  AiVideoStudio.prototype.loadHistory = async function () {
    try {
      var limit = Number(this.getAttribute('history-limit')) || 50;
      var data = await this.api('/tasks?limit=' + encodeURIComponent(limit));
      this._state.history = data.tasks || [];
      this.renderHistory();
    } catch (e) {
      if (e.status === 401) this.showLogin();
    }
  };

  AiVideoStudio.prototype.modelLabel = function (id) {
    var m = this._state.models.find(function (x) { return x.id === id; });
    return m ? (m.label || m.id) : (id || '');
  };

  AiVideoStudio.prototype.statusBadgeClass = function (status) {
    if (status === 'failed') return 'badge failed';
    if (status === 'succeeded') return 'badge succeeded';
    if (status === 'queued' || status === 'submitting') return 'badge pending';
    return 'badge';
  };

  AiVideoStudio.prototype.showLibraryMsg = function (msg, isErr) {
    var el = this.$('#library-msg');
    if (this._state.libraryMsgTimer) { clearTimeout(this._state.libraryMsgTimer); this._state.libraryMsgTimer = null; }
    if (!msg) { el.hidden = true; el.textContent = ''; el.className = 'notice ok'; return; }
    el.hidden = false;
    el.textContent = msg;
    el.className = isErr ? 'notice err' : 'notice ok';
    var self = this;
    this._state.libraryMsgTimer = setTimeout(function () { self.showLibraryMsg(''); }, 4000);
  };

  // 计算当前筛选下的清空范围：failed=清空失败，scope=清空当前筛选对应的终态任务
  AiVideoStudio.prototype.clearTarget = function (mode) {
    var st = this._state;
    var kind = st.libraryKind === 'video' || st.libraryKind === 'image' ? st.libraryKind : '';
    if (mode === 'failed') {
      var failedCount = historyCounts(filterHistory(st.history, { kind: kind || 'all', status: 'failed' })).failed;
      if (!failedCount) return null;
      return { kind: kind, status: 'failed', count: failedCount };
    }
    var status = st.libraryStatus;
    if (status === 'active') return null;
    var statusParam = status === 'succeeded' || status === 'failed' ? status : '';
    if (!kind && !statusParam) return null;
    var n = 0;
    st.history.forEach(function (t) {
      if (!t) return;
      if (kind && taskKind(t) !== kind) return;
      if (statusParam && t.status !== statusParam) return;
      if (TERMINAL[t.status]) n++;
    });
    if (!n) return null;
    return { kind: kind, status: statusParam, count: n };
  };

  AiVideoStudio.prototype.clearTargetLabel = function (target) {
    var kindText = target.kind === 'video' ? '视频库' : target.kind === 'image' ? '图片库' : '全部作品';
    var statusText = target.status === 'failed' ? '失败任务' : target.status === 'succeeded' ? '已完成作品' : '已完成和失败任务';
    return kindText + '中的' + statusText;
  };

  AiVideoStudio.prototype.requestClear = function (mode) {
    var target = this.clearTarget(mode);
    if (!target || this._state.clearing) return;
    this._state.confirmClear = target;
    this.renderHistory();
  };

  AiVideoStudio.prototype.clearTasks = async function (target) {
    var st = this._state;
    if (st.clearing) return;
    st.clearing = true;
    this.renderHistory();
    try {
      var qs = [];
      if (target.kind) qs.push('kind=' + encodeURIComponent(target.kind));
      if (target.status) qs.push('status=' + encodeURIComponent(target.status));
      var data = await this.api('/tasks' + (qs.length ? '?' + qs.join('&') : ''), { method: 'DELETE' });
      st.confirmClear = null;
      var cur = st.current;
      if (cur && TERMINAL[cur.status] &&
          (!target.kind || taskKind(cur) === target.kind) &&
          (!target.status || cur.status === target.status)) {
        st.current = null;
        this.stopWatching();
        this.renderCurrent();
      }
      this.showLibraryMsg('已清空 ' + (Number(data.deleted) || 0) + ' 个任务');
      await this.loadHistory();
    } catch (e) {
      if (e.status === 401) this.showLogin();
      else this.showLibraryMsg('清空失败：' + (e.message || '请重试'), true);
    } finally {
      st.clearing = false;
      this.renderHistory();
    }
  };

  AiVideoStudio.prototype.libraryThumb = function (t, kind) {
    var hasMedia = t.status === 'succeeded' && t.previewUrl;
    if (hasMedia && kind === 'image') {
      return '<span class="lib-thumb image"><img src="' + escapeHtml(t.previewUrl) + '" alt="" loading="lazy"></span>';
    }
    if (hasMedia && kind === 'video') {
      // 作品库只显示静态占位，避免大量 <video> 同时请求视频导致卡顿；点击后在结果区加载播放。
      return '<span class="lib-thumb video-ready"><span class="lib-play" aria-hidden="true">▶</span></span>';
    }
    if (!TERMINAL[t.status]) {
      return '<span class="lib-thumb"><span class="lib-placeholder"><span class="lib-spinner"></span><span>' + escapeHtml(statusLabel(t.status)) + '</span></span></span>';
    }
    if (t.status === 'failed') {
      return '<span class="lib-thumb"><span class="lib-placeholder failed"><span class="glyph">!</span><span>生成失败</span></span></span>';
    }
    return '<span class="lib-thumb"><span class="lib-placeholder"><span class="glyph">' + (kind === 'image' ? '▧' : '▶') + '</span><span>' + (kind === 'image' ? '图片' : '视频') + '</span></span></span>';
  };

  AiVideoStudio.prototype.renderLibraryControls = function (counts, filteredCount) {
    var self = this;
    var st = this._state;
    this.shadowRoot.querySelectorAll('#library-kind [data-kind]').forEach(function (btn) {
      var k = btn.getAttribute('data-kind');
      btn.setAttribute('aria-pressed', st.libraryKind === k ? 'true' : 'false');
      btn.textContent = btn.getAttribute('data-label') + ' ' + counts[k];
    });
    this.shadowRoot.querySelectorAll('#library-status [data-status]').forEach(function (btn) {
      var s = btn.getAttribute('data-status');
      btn.setAttribute('aria-pressed', st.libraryStatus === s ? 'true' : 'false');
      btn.textContent = btn.getAttribute('data-label') + ' ' + counts[s];
    });
    this.$('#library-summary').textContent = counts.all
      ? '共 ' + counts.all + ' 个 · 视频 ' + counts.video + ' · 图片 ' + counts.image + ' · 进行中 ' + counts.active + ' · 失败 ' + counts.failed
      : '暂无作品';

    var failedTarget = this.clearTarget('failed');
    var failedBtn = this.$('#clear-failed');
    failedBtn.disabled = !failedTarget || st.clearing;
    failedBtn.textContent = '清空失败' + (failedTarget ? '（' + failedTarget.count + '）' : '');

    var scopeTarget = this.clearTarget('scope');
    var scopeBtn = this.$('#clear-scope');
    scopeBtn.hidden = !(st.libraryKind !== 'all' || st.libraryStatus !== 'all');
    scopeBtn.disabled = !scopeTarget || st.clearing;
    scopeBtn.textContent = '清空当前筛选' + (scopeTarget ? '（' + scopeTarget.count + '）' : '');

    var confirm = this.$('#confirm-bar');
    var target = st.confirmClear;
    confirm.hidden = !target;
    if (target) {
      this.$('#confirm-text').textContent = '确定清空「' + this.clearTargetLabel(target) + '」共 ' + target.count + ' 个任务吗？记录与已生成的文件将永久删除，无法恢复。';
      this.$('#confirm-clear').disabled = st.clearing;
      this.$('#confirm-clear').textContent = st.clearing ? '正在清空…' : '确认清空';
    }
    return filteredCount;
  };

  AiVideoStudio.prototype.renderHistory = function () {
    var self = this;
    var st = this._state;
    var root = this.$('#history');
    var all = st.history;
    var counts = historyCounts(all);
    var list = filterHistory(all, { kind: st.libraryKind, status: st.libraryStatus });
    this.renderLibraryControls(counts, list.length);
    if (!list.length) {
      root.innerHTML = '<div class="lib-empty"><span class="glyph">' + (counts.all ? '⌕' : '✦') + '</span><span>' +
        (counts.all ? '当前筛选下没有任务，试试切换分类或状态。' : '还没有作品，生成后会出现在这里。') + '</span></div>';
      return;
    }
    root.innerHTML = list.map(function (t) {
      var current = st.current && st.current.id === t.id;
      var kind = taskKind(t);
      var statusGrp = taskStatusGroup(t);
      var param = kind === 'image' ? (t.resolution || '') : ((t.duration ? t.duration + ' 秒' : '') + (t.resolution ? ' · ' + t.resolution : ''));
      var meta = [self.modelLabel(t.model), param].filter(Boolean).join(' · ');
      return '<button type="button" class="lib-item is-' + statusGrp + '" data-task-id="' + escapeHtml(t.id) + '" aria-current="' + (current ? 'true' : 'false') + '">' +
        self.libraryThumb(t, kind) +
        '<span class="lib-info">' +
          '<span class="lib-badges"><span class="' + self.statusBadgeClass(t.status) + '">' + escapeHtml(statusLabel(t.status)) + '</span>' +
            '<span class="badge kind">' + (kind === 'image' ? '图片' : '视频') + '</span>' +
            '<span class="lib-time">' + escapeHtml(formatTime(t.createdAt)) + '</span>' +
          '</span>' +
          '<span class="lib-prompt">' + escapeHtml(t.prompt || '') + '</span>' +
          '<span class="lib-meta">' + escapeHtml(meta) + '</span>' +
        '</span>' +
      '</button>';
    }).join('');
  };

  AiVideoStudio.prototype.renderCurrent = function () {
    var task = this._state.current;
    var body = this.$('#current-body');
    if (!task) {
      body.innerHTML = '<div class="result-empty"><div class="orb">' + SPARK_ICON + '</div>' +
        '<div class="result-empty-title">等待你的第一个创意</div>' +
        '<div class="hint">在左侧选择模式和模型，写下画面描述后点击生成。结果会自动添加“AI 生成”水印与文件元数据标识。</div></div>';
      return;
    }
    var image = isImageTask(task);
    var profile = this._state.models.find(function (m) { return m.id === task.model; });
    var kindText = image ? '图片' : '视频';
    var param = image ? (task.resolution || '') : ((task.duration || '') + ' 秒 · ' + (task.resolution || ''));
    var progress = task.progress == null ? null : Math.max(0, Math.min(100, Number(task.progress)));
    var html = '<div class="status-line">' +
      '<span class="' + this.statusBadgeClass(task.status) + '">' + escapeHtml(statusLabel(task.status)) + '</span>' +
      '<span class="badge kind">' + kindText + '</span>' +
      '<span class="meta">' + escapeHtml(this.modelLabel(task.model)) + (param ? ' · ' + escapeHtml(param) : '') + '</span>' +
      '<span class="spacer"></span><span class="meta">' + escapeHtml(formatTime(task.createdAt)) + '</span></div>';

    if (!TERMINAL[task.status]) {
      html += progress == null
        ? '<div class="bar indeterminate" aria-label="生成中"><i></i></div>'
        : '<div class="bar" aria-label="进度 ' + progress + '%"><i style="width:' + progress + '%"></i></div>';
      var waiting = task.status === 'queued' || task.status === 'submitting';
      html += '<div class="meta" style="margin-top:8px">' +
        (waiting ? '任务已提交，等待 AI 服务接收…' : (image ? '正在生成图片并合成水印，离开页面后可稍后在历史任务中查看。' : '正在生成视频并合成水印，离开页面后可稍后在历史任务中查看。')) +
        '</div>';
      html += '<div class="skeleton" aria-hidden="true"></div>';
    }

    if (task.status === 'succeeded' && task.previewUrl) {
      if (image) {
        html += '<div class="media-frame image"><img class="result-media" src="' + escapeHtml(task.previewUrl) + '" alt="AI 生成图片" loading="lazy"></div>';
      } else {
        html += '<div class="media-frame"><video class="result-media" controls playsinline preload="metadata" src="' + escapeHtml(task.previewUrl) + '"></video></div>';
      }
      html += '<div class="result-actions">' +
        '<a class="btn primary" href="' + escapeHtml(task.downloadUrl || task.previewUrl) + '" download>下载' + kindText + '（含 AI 标识）</a>' +
        '<button type="button" class="btn ghost" data-act="reuse">复用参数</button>' +
        (!image && profile && profile.supportsImage ? '<button type="button" class="btn ghost" data-act="tweak">修改此视频</button>' : '') +
        '</div>';
      html += '<div class="meta" style="margin-top:8px">已自动合成“AI 生成”水印与文件元数据标识。</div>';
    }

    if (task.status === 'failed') {
      html += '<div class="notice err" style="margin-top:12px">' + escapeHtml((task.error && task.error.message) || '生成失败') +
        '<div class="meta" style="margin-top:4px">' + escapeHtml(retrySuggestion(task)) + '</div></div>';
      if (canRetry(task)) {
        html += '<div class="result-actions"><button type="button" class="btn ghost" data-act="retry">重新提交</button>' +
          '<button type="button" class="btn ghost" data-act="reuse">复用参数</button></div>';
      }
    }

    html += '<div class="result-prompt"><span class="meta">提示词</span><br>' + escapeHtml(task.prompt || '') + '</div>';
    body.innerHTML = html;
    if (this._autoplayCurrent) {
      this._autoplayCurrent = false;
      var video = body.querySelector('video.result-media');
      if (video && typeof video.play === 'function') {
        try {
          var p = video.play();
          if (p && typeof p.catch === 'function') p.catch(function () { /* 浏览器阻止自动播放时由用户点击播放 */ });
        } catch (e) { /* 忽略 */ }
      }
    }
  };

  customElements.define('ai-video-studio', AiVideoStudio);
  global.AiVideoStudio = {
    STATUS_LABELS: STATUS_LABELS, statusLabel: statusLabel, buildTaskPayload: buildTaskPayload,
    groupModelsByMode: groupModelsByMode,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
