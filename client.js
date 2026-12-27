// Harness Kit — Client panel v2（M4b 作战室）。
// 顶栏（工作区切换/同步健康/⚙🕘＋⟳）→「需要你」注意力条 → 泳道三列（规划中/实施中/待归档）
// → 底部折叠历史板；独立视图：配置（⚙）与团队动态（🕘）；立项走居中模态。
// 数据：Host webServer 端点（state 3s 轮询；config/activity 进视图时拉取；sync 立即同步）。
window.__ModuleLoader__.load({
  id: 'dsh-harness-kit',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    // 注入圆点动画 + 表单可读性样式（每次装载都重写，保证 HMR 后样式同步）
    {
      let style = document.getElementById('hk-style');
      if (!style) {
        style = document.createElement('style');
        style.id = 'hk-style';
        document.head.appendChild(style);
      }
      style.textContent =
        '@keyframes hk-breathe{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}' +
        '@keyframes hk-pulse{0%,100%{opacity:1}50%{opacity:.35}}' +
        '.hk-dot-current{animation:hk-breathe 1.6s ease-in-out infinite}' +
        '.hk-sync-checking{animation:hk-pulse 1.2s ease-in-out infinite}' +
        // 占位符：UA 默认灰不随主题，暗色下几乎不可读 → 显式跟随主题次级文字色
        '.hk-root input::placeholder,.hk-root textarea::placeholder{color:var(--dsw-alias-label-secondary);opacity:.65}' +
        '.hk-root input:focus,.hk-root select:focus,.hk-root textarea:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}' +
        '.hk-browse-row:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent)}';
    }

    const V = {
      bg: 'var(--dsw-alias-bg-layer-1)',
      bg2: 'var(--dsw-alias-bg-layer-2)',
      overlay: 'var(--dsw-alias-bg-overlay)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      brand: 'var(--dsw-alias-brand-primary)',
      // 品牌色按钮上的文字色：亮主题白字深底、暗主题深字白底（主题按系统反转）
      brandInvert: 'var(--dsw-alias-label-primary-inverted, #fff)',
      text: 'var(--dsw-alias-label-primary)',
      sub: 'var(--dsw-alias-label-secondary)',
      err: 'var(--dsw-alias-state-error-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    };
    // 主题自适应浅面：bg-layer-2 在浅色主题下与底色同为纯白、在暗色下区分度也低，
    // 改用「主文字色低透明度」混合，明暗两态都保证结构可见。
    const tint = (pct) => `color-mix(in srgb, var(--dsw-alias-label-primary) ${pct}%, transparent)`;
    V.surface = tint(4);    // 泳道/区块底
    V.fieldBg = tint(3);    // 输入框底
    V.modalShadow = '0 10px 36px rgba(0, 0, 0, 0.35)';

    // 新建任务参考材料：工作区多选/整目录 + 本机上传，统一由 /hk-new 拷入任务 inputs/
    const MATERIAL_MAX_FILES = 50;
    const MATERIAL_MAX_BYTES = 100 * 1024 * 1024;
    const MATERIAL_MAX_FILE_BYTES = 50 * 1024 * 1024;
    const quoteArg = (value) => {
      const s = String(value ?? '');
      return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `"${s.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
    };
    const refName = (p) => String(p ?? '').replace(/[/\\]+$/, '').split(/[/\\]/).pop() || String(p ?? '');
    const refIcon = (ref) => {
      const name = String(ref?.name ?? ref?.path ?? '');
      const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
      if (ref?.kind === 'dir' || name.endsWith('/')) return '📁';
      if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.bmp', '.tif', '.tiff', '.avif'].includes(ext)) return '🖼';
      return '📄';
    };
    const humanSize = (n) => {
      if (!Number.isFinite(n) || n <= 0) return '';
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / 1024 / 1024).toFixed(1)} MB`;
    };
    const newBatchId = () => {
      try { return crypto.randomUUID(); } catch { return `hk-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`; }
    };
    // 任务名规则与内核 TASK_NAME_RE 一致（英文/数字开头，可含 -_）；用于输入即提示，
    // 避免用户输入中文后「立项」按钮无声禁用、不知道哪里错了。
    const TASK_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
    const taskNameError = (value) => {
      const name = String(value ?? '').trim();
      if (!name || TASK_NAME_PATTERN.test(name)) return '';
      if (/[\u3400-\u9fff\uf900-\ufaff]/.test(name)) return '任务名不能含中文：请改用英文/数字/-_，或留空自动起名';
      if (!/^[A-Za-z0-9]/.test(name)) return '任务名需以英文或数字开头';
      return '任务名只能包含英文、数字、- 和 _';
    };

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', height: '100%', fontSize: 13, lineHeight: 1.5, color: V.text, overflow: 'hidden' },
      body: { flex: 1, overflowY: 'auto', padding: '0 16px 24px' },
      header: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', borderBottom: `1px solid ${V.border}`, flexWrap: 'wrap' },
      hTitle: { fontWeight: 600, fontSize: 14 },
      // 模型下拉建议（provider 切换/取消映射时过滤）——宿主端用，保持同源
      modelSuggest: (models, provider) => (models ?? []).filter((mo) => !provider || mo.provider === provider).flatMap((mo) => mo.models ?? []).map((m) => m.id),
      select: { padding: '3px 8px', borderRadius: 8, border: `1px solid ${V.border2}`, background: V.bg, color: V.text, fontSize: 12, maxWidth: 220 },
      iconBtn: { width: 28, height: 28, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: 8, border: `1px solid ${V.border}`, background: 'transparent', color: V.text, cursor: 'pointer', fontSize: 14 },
      btn: (disabled, primary) => ({
        padding: '4px 12px', borderRadius: 8, fontSize: 12, cursor: disabled ? 'not-allowed' : 'pointer',
        border: primary ? 'none' : `1px solid ${V.border2}`,
        background: primary ? V.brand : 'transparent',
        color: primary ? V.brandInvert : V.text, opacity: disabled ? 0.45 : 1,
      }),
      attn: (level) => ({
        display: 'flex', alignItems: 'center', gap: 10, padding: '6px 12px', marginBottom: 6, borderRadius: 8, fontSize: 12,
        background: `color-mix(in srgb, ${level === 'block' ? V.err : V.warn} 12%, transparent)`,
        borderLeft: `3px solid ${level === 'block' ? V.err : V.warn}`,
      }),
      lanes: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12 },
      lane: { flex: '1 1 220px', minWidth: 220, background: V.surface, borderRadius: 8, padding: 8, display: 'flex', flexDirection: 'column', gap: 8 },
      laneHead: { display: 'flex', justifyContent: 'space-between', fontSize: 12, color: V.sub, padding: '2px 4px', fontWeight: 600 },
      card: { background: V.bg, border: `1px solid ${V.border2}`, borderRadius: 8, padding: '10px 12px', cursor: 'pointer' },
      cardTitle: { fontWeight: 600, fontSize: 14, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
      capsule: { fontSize: 10, padding: '1px 6px', borderRadius: 8, border: `1px solid ${V.border2}`, color: V.sub },
      avatar: { width: 16, height: 16, borderRadius: '50%', background: V.brand, color: V.brandInvert, fontSize: 10, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
      statusLine: { fontSize: 12, color: V.sub, marginTop: 3 },
      dots: { display: 'flex', gap: 5, alignItems: 'center', marginTop: 8 },
      actions: { display: 'flex', gap: 6, marginTop: 10, alignItems: 'center' },
      detail: { marginTop: 8, paddingTop: 8, borderTop: `1px solid ${V.border}`, fontSize: 12, color: V.sub },
      history: { marginTop: 16, border: `1px solid ${V.border2}`, borderRadius: 8 },
      histHead: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', cursor: 'pointer', fontSize: 12, color: V.sub, fontWeight: 600 },
      table: { borderCollapse: 'collapse', width: '100%', fontSize: 12 },
      th: { textAlign: 'left', padding: '4px 10px', borderBottom: `1px solid ${V.border2}`, color: V.sub, whiteSpace: 'nowrap' },
      td: { padding: '4px 10px', borderBottom: `1px solid ${V.border}`, verticalAlign: 'top' },
      input: { padding: '4px 10px', borderRadius: 8, border: `1px solid ${V.border2}`, background: V.fieldBg, color: V.text, fontSize: 12, width: '100%', boxSizing: 'border-box' },
      overlayBox: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 },
      modal: { background: V.bg, borderRadius: 10, border: `1px solid ${V.border2}`, boxShadow: V.modalShadow, padding: 20, width: 420, maxWidth: '92vw', maxHeight: '86vh', overflowY: 'auto' },
      field: { marginBottom: 12 },
      label: { fontSize: 12, color: V.sub, marginBottom: 4, display: 'block' },
      toast: (okv) => ({ padding: '8px 12px', borderRadius: 8, fontSize: 12, background: V.bg, border: `1px solid ${okv ? V.ok : V.err}`, boxShadow: V.modalShadow, color: V.text, marginBottom: 6, maxWidth: 420, whiteSpace: 'pre-wrap', cursor: okv ? 'default' : 'pointer' }),
      toastWrap: { position: 'fixed', bottom: 16, right: 16, zIndex: 200 },
      empty: { textAlign: 'center', padding: '40px 0', color: V.sub },
      section: { background: V.surface, borderRadius: 8, padding: 14, marginBottom: 12 },
      secTitle: { fontWeight: 600, fontSize: 13, marginBottom: 8 },
      kv: { display: 'flex', gap: 8, fontSize: 12, marginBottom: 4 },
      day: { fontSize: 11, color: V.sub, fontWeight: 600, margin: '12px 0 6px', borderBottom: `1px solid ${V.border}`, paddingBottom: 4 },
      actRow: { display: 'flex', gap: 8, alignItems: 'flex-start', padding: '5px 0', fontSize: 12 },
      syncDot: (color, checking) => ({ width: 8, height: 8, borderRadius: '50%', background: color, flexShrink: 0 }),
      obCard: { flex: '1 1 240px', minWidth: 240, background: V.surface, border: `1px solid ${V.border2}`, borderRadius: 10, padding: 16, cursor: 'pointer' },
      pre: { background: V.bg, border: `1px solid ${V.border}`, borderRadius: 8, padding: 10, fontSize: 11, whiteSpace: 'pre-wrap', maxHeight: 260, overflowY: 'auto', fontFamily: 'monospace', marginTop: 8 },
    };

    const LANES = [
      { id: 'plan', name: '规划中' },
      { id: 'build', name: '实施中' },
      { id: 'archive', name: '待归档' },
    ];

    const SYNC_META = {
      clean: { color: 'var(--dsw-alias-state-success-primary)', label: '已同步' },
      ahead: { color: 'var(--dsw-alias-state-success-primary)', label: '本地领先' },
      behind: { color: 'var(--dsw-alias-state-warn-primary)', label: '落后远端' },
      diverged: { color: 'var(--dsw-alias-state-warn-primary)', label: '已分叉' },
      blocked: { color: 'var(--dsw-alias-state-error-primary)', label: '同步冲突' },
      offline: { color: 'var(--dsw-alias-state-error-primary)', label: '远端不可达' },
      unknown: { color: 'var(--dsw-alias-state-error-primary)', label: '状态未知' },
      checking: { color: 'var(--dsw-alias-state-idle-primary)', label: '检查中' },
      local: { color: 'var(--dsw-alias-state-idle-primary)', label: '本地模式' },
      'no-remote': { color: 'var(--dsw-alias-state-idle-primary)', label: '未配远端' },
      embedded: { color: 'var(--dsw-alias-state-success-primary)', label: '随工作区仓' },
    };

    // .harness 无独立 git、被工作区根仓库跟踪时（layout==='embedded'），同步状态随根仓库
    // 计算，标签统一加后缀说明归属，避免与「独立资产仓库」语义混淆。
    const withLayout = (meta, sync) =>
      sync?.layout === 'embedded' && sync?.state !== 'embedded' ? { ...meta, label: `${meta.label}·随工作区仓` } : meta;

    function relDay(dateStr) {
      if (!dateStr || dateStr === '—') return '';
      const d = new Date(dateStr);
      if (Number.isNaN(d.getTime())) return dateStr;
      const days = Math.floor((Date.now() - d.getTime()) / 86400000);
      if (days <= 0) return '今天';
      if (days === 1) return '昨天';
      return `${days} 天前`;
    }

    function Icon(props) {
      const size = (props && props.size) || 20;
      // 侧栏常驻提醒：任一工作区有「需要你」项时，在图标角上点一个红点，
      // 用户即使不打开插件也能注意到；会话内的详细提示见 AttentionDock。
      const [alert, setAlert] = useState(false);
      useEffect(() => {
        let cancelled = false;
        const load = () => {
          fetch('/harness-kit/state').then((r) => r.json()).then((json) => {
            if (cancelled || !json?.ok) return;
            setAlert((json.workspaces ?? []).some((w) => (w.attention ?? []).length > 0));
          }).catch(() => { /* 网络抖动忽略 */ });
        };
        void load();
        const timer = setInterval(load, 15000);
        return () => { cancelled = true; clearInterval(timer); };
      }, []);
      return h('span', { style: { position: 'relative', display: 'inline-block', width: size, height: size, lineHeight: 0 } },
        h('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true, style: { display: 'block' } },
          h('path', { d: 'M4 5h16M4 12h16M4 19h10', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', fill: 'none' }),
          h('circle', { cx: 19, cy: 19, r: 2.4, fill: 'currentColor' })),
        alert && h('span', {
          'aria-hidden': true,
          className: 'hk-alert-dot',
          style: {
            position: 'absolute', top: -1, right: -1, width: 7, height: 7, borderRadius: '50%',
            background: V.err, boxShadow: `0 0 0 1px ${V.bg}`,
          },
        }));
    }

    // 看板链词表 → 中文显示名（证据推导路径的阶段名本身即中文，原样通过）
    const STAGE_LABEL = {
      propose: '需求方案', Dev: '开发', CR: '代码审查', TE: '测试', 验证: '验证',
      审批1: '方案审批', 审批2: '交付审批', 质量门: '质量门', 影响面: '影响面分析',
    };
    const stageLabel = (name) => STAGE_LABEL[name] || name;

    // 阶段圆点（审批为菱形；跳过为空心；阻塞为红色）
    function Dots({ stages }) {
      return h('div', { style: S.dots },
        stages.map((s, i) => {
          const isApproval = s.kind === 'approval';
          const base = {
            width: 8, height: 8, display: 'inline-block', flexShrink: 0,
            borderRadius: isApproval ? 2 : '50%', transform: isApproval ? 'rotate(45deg)' : 'none',
            background: s.done ? V.ok : s.blocked ? V.err : s.skipped ? 'transparent' : 'var(--dsw-alias-border-l2)',
            border: s.skipped ? '1px solid var(--dsw-alias-border-l2)' : 'none',
          };
          const state = s.done ? ' · 已完成' : s.blocked ? ' · 阻塞' : s.skipped ? ' · 已跳过' : s.current ? ' · 当前阶段' : ' · 待进行';
          return h('span', {
            key: i, title: `${stageLabel(s.name)}${state}${isApproval ? ' · 审批点' : ''}`,
            className: s.current ? 'hk-dot-current' : undefined,
            style: s.current ? { ...base, background: V.brand } : base,
          });
        }));
    }

    // 会话内工作区提醒：与面板「需要你」同源的 attention，常驻在输入框上方；
    // 用户不打开插件也能看到阻塞项（工作区裁决/同步落后/待归档/初始化缺件）。
    function AttentionDock({ session, ctx }) {
      const sessionId = session?.sessionId ?? session?.id ?? null;
      const [data, setData] = useState(null);
      const [busy, setBusy] = useState(false);
      const [note, setNote] = useState(null);
      const [expanded, setExpanded] = useState(false);
      const [refreshKey, setRefreshKey] = useState(0);

      useEffect(() => {
        if (!sessionId) { setData(null); return undefined; }
        let cancelled = false;
        const load = async () => {
          try {
            const res = await fetch('/harness-kit/state');
            const json = await res.json();
            if (cancelled || !json?.ok) return;
            const ws = (json.workspaces ?? []).find((w) => (w.sessions ?? []).some((s) => s.id === sessionId));
            const items = ws?.attention ?? [];
            setData(items.length > 0 ? { ws, items } : null);
          } catch { /* 网络抖动：保留上一条提醒 */ }
        };
        void load();
        const timer = setInterval(() => { void load(); }, 15000);
        return () => { cancelled = true; clearInterval(timer); };
      }, [sessionId, refreshKey]);

      if (!data) return null;
      const { ws, items } = data;
      const level = items.some((a) => a.level === 'block') ? 'block' : 'warn';
      const color = level === 'block' ? V.err : V.warn;
      const shown = expanded ? items : items.slice(0, 1);

      const post = async (url, body) => {
        setBusy(true);
        setNote(null);
        try {
          const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
          const json = await res.json();
          setNote(json?.ok
            ? '已提交，等待执行结果…'
            : json?.decision
              ? '需要你确认：请在下方选项中选择处理方式'
              : (json?.error || '操作失败'));
        } catch (e) {
          setNote(String(e?.message ?? e));
        } finally {
          setBusy(false);
          // 决策选项执行后尽快刷新注意力条，避免用户等 15s 轮询才看到状态变化。
          setRefreshKey((k) => k + 1);
        }
      };
      const run = (line) => post('/harness-kit/command', { workspace: ws.id, line, sessionId });
      const pullNow = () => post('/harness-kit/sync/apply', { workspace: ws.id, mode: 'pull' });
      const openPanel = () => { try { ctx.get('layout')?.selectPanel?.('harness-kit'); } catch { /* ignore */ } };
      const jump = (task) => {
        const t = (ws.tasks ?? []).find((x) => x.task === task);
        if (t?.sessionId) { try { ctx.get('uiWorkspace')?.openSession?.(t.sessionId); } catch { /* ignore */ } }
      };

      const btn = (label, onClick, primary) => h('button', {
        style: S.btn(busy, primary), disabled: busy, title: label, onClick,
      }, label);

      return h('div', {
        className: 'hk-attention-dock',
        style: {
          width: '100%', boxSizing: 'border-box', padding: '8px 12px', marginBottom: 8,
          borderRadius: 8, fontSize: 12, lineHeight: 1.5,
          background: `color-mix(in srgb, ${color} 10%, transparent)`,
          border: `1px solid color-mix(in srgb, ${color} 35%, transparent)`,
          borderLeft: `3px solid ${color}`,
          color: V.text,
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { color, fontWeight: 600 } }, level === 'block' ? '⛔ 工作区提醒' : '⚠️ 工作区提醒'),
          h('span', { style: { color: V.sub, fontSize: 11 } }, `${items.length} 项`),
          h('span', { style: { flex: 1 } }),
          items.length > 1 && btn(expanded ? '收起' : '展开全部', () => setExpanded((v) => !v), false),
          btn('打开面板', openPanel, false)),
        shown.map((a, i) => h('div', { key: i, style: { marginTop: 4 } },
          h('div', {
            style: expanded
              ? { whiteSpace: 'pre-wrap', color: V.text }
              : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', color: V.text },
          }, a.text),
          h('div', { style: { display: 'flex', gap: 6, marginTop: 4, flexWrap: 'wrap' } },
            (a.options ?? []).map((o) => btn(o.label, () => run(o.line), o.primary)),
            a.line && !(a.options ?? []).length && btn('处理', () => run(a.line), true),
            a.sync && btn('拉取远端', pullNow, false),
            a.sync && btn('打开同步', openPanel, true),
            a.init && btn('运行初始化', () => run('/hk-init'), true),
            a.jump && a.task && btn('转到会话', () => jump(a.task), false)))),
        note && h('div', { style: { marginTop: 4, fontSize: 11, color: V.sub } }, note));
    }

    // 时长：<60s 用秒，<60m 用分，否则小时。活跃时间已扣除 ask_user_question 等用户回答；
    // 其余等待（包括未结束的 ask、turn 之间的空档）仍体现在墙钟里。
    const dur = (ms) => {
      if (typeof ms !== 'number' || !(ms > 0)) return '—';
      const s = ms / 1000;
      if (s < 60) return `${Math.round(s)}s`;
      const m = s / 60;
      if (m < 60) return `${m < 10 ? m.toFixed(1) : Math.round(m)}m`;
      return `${(m / 60).toFixed(1)}h`;
    };

    // token 展示辅助（DSH 口径）：inputTokens 即未缓存输入，cacheReadTokens 另计；
    // 命中率 = 缓存读取 ÷（未缓存输入 + 缓存读取）。兼容旧归档快照（现场推导）。
    const tokenBreakdown = (x) => {
      const input = typeof x?.inputTokens === 'number' ? x.inputTokens : null;
      const cacheRead = typeof x?.cacheReadTokens === 'number' ? x.cacheReadTokens : null;
      const uncached = typeof x?.uncachedInputTokens === 'number' ? x.uncachedInputTokens : input;
      // 命中率依附于输入拆分：没有「未缓存输入」指标（输入缺失）时，命中率同样显示 —。
      const rate = uncached == null
        ? null
        : (typeof x?.cacheHitRate === 'number'
          ? x.cacheHitRate
          : (cacheRead != null && cacheRead > 0 && (input + cacheRead) > 0 ? cacheRead / (input + cacheRead) : null));
      return { uncached, cacheRead, output: typeof x?.outputTokens === 'number' ? x.outputTokens : null, rate };
    };
    const pct = (r) => (typeof r === 'number' ? `${(r * 100).toFixed(1)}%` : '—');

    // 上下文成本诊断（只读）：阈值按 DSH compaction-basic 默认公式估算
    // floor(min(W×ratio, W−O−64K))。峰值贴阈值 = 上下文一路顶到上限，每步都在重发全量历史。
    function contextCostCard(d) {
      const t = d.totals ?? {};
      const n = (x) => (typeof x === 'number' ? x.toLocaleString() : '—');
      // 大数折成「万/亿」，一眼能读
      const big = (x) => {
        if (typeof x !== 'number') return '—';
        if (x >= 1e8) return `${(x / 1e8).toFixed(2)} 亿`;
        if (x >= 1e4) return `${(x / 1e4).toFixed(1)} 万`;
        return x.toLocaleString();
      };
      const peak = typeof t.peakContextTokens === 'number' ? t.peakContextTokens : null;
      const avg = typeof t.avgContextTokens === 'number' ? t.avgContextTokens : null;
      const steps = typeof t.contextSteps === 'number' ? t.contextSteps : null;
      const route = t.route ?? null;
      const dsh = typeof route?.compactionThreshold === 'number' ? route.compactionThreshold : null;
      if (peak == null && dsh == null) return null;
      // 参照系统一用 HK 自己的预算：面板要回答「我们的策略有没有守住」，不是 DSH 的阈值。
      // 只有老快照没记预算时才退回 DSH 阈值。
      const budget = typeof t.contextBudgetTokens === 'number' ? t.contextBudgetTokens : null;
      const ref = budget ?? dsh;
      const win = typeof route?.contextWindow === 'number' ? route.contextWindow : null;
      const overCount = typeof t.contextOverBudgetSteps === 'number' ? t.contextOverBudgetSteps
        : (typeof t.contextOverWarnSteps === 'number' ? t.contextOverWarnSteps : null);
      const overRatio = overCount != null && steps ? overCount / steps : null;
      const peakRatio = ref && peak != null ? peak / ref : null;
      const totalInput = (typeof t.uncachedInputTokens === 'number' ? t.uncachedInputTokens : 0)
        + (typeof t.cacheReadTokens === 'number' ? t.cacheReadTokens : 0);
      const meta = ref != null
        ? `${budget != null ? '预算' : 'DSH 阈值'} ${n(ref)}${win ? `（窗口的 ${pct(ref / win)}）` : ''}`
        : '阈值未知（会话未记录上下文窗口）';
      const main = [
        peak != null ? `峰值 ${n(peak)}` : '',
        avg != null ? `平均 ${n(avg)}` : '',
        totalInput > 0 ? `输入合计 ${big(totalInput)}` : '',
      ].filter(Boolean).join(' · ');
      // 进度条 = 超预算步数占比（压缩策略的效果）；老快照退回峰值/参照系
      const ratio = overRatio ?? peakRatio;
      const level = ratio == null ? V.sub : ratio >= 0.5 ? V.err : ratio > 0.2 ? V.warn : V.ok;
      const sub = [];
      if (overCount != null && steps) {
        sub.push(`${budget != null ? '超预算' : '超 30 万'} ${overCount}/${steps} 步${overRatio != null ? `（${pct(overRatio)}）` : ''}`);
      }
      const cp = d.compaction;
      const cpAt = cp?.at ? new Date(cp.at) : null;
      if (cpAt && !Number.isNaN(cpAt.getTime())) {
        const pad = (x) => String(x).padStart(2, '0');
        const when = `${cpAt.getMonth() + 1}-${cpAt.getDate()} ${pad(cpAt.getHours())}:${pad(cpAt.getMinutes())}`;
        const count = typeof cp.count === 'number' ? cp.count : null;
        sub.push(count != null && count > 1
          ? `压缩 ${count} 次 · 累计折叠 ${big(cp.totalFolded)}（最近 ${when} ${big(cp.folded)}）`
          : `最近压缩 ${when} · 折叠 ${big(cp.folded)}`);
      }
      // 只有真的贴着 DSH 触发点才提示：说明这次是 DSH 兜的底，HK 没赶上
      const hitDsh = budget != null && dsh != null && peak != null && peak >= dsh * 0.95;
      return h('div', { style: { marginTop: 6, padding: '6px 8px', border: `1px solid ${V.border}`, borderRadius: 6, background: V.surface } },
        h('div', { style: { fontSize: 11, color: V.sub } }, `上下文成本 · ${meta}`),
        h('div', { style: { fontSize: 11, marginTop: 4, color: level } }, main),
        ratio != null && h('div', { style: { height: 6, borderRadius: 3, background: V.fieldBg, marginTop: 4, overflow: 'hidden' } },
          h('div', { style: { height: '100%', width: `${Math.min(100, ratio * 100)}%`, background: level } })),
        sub.length > 0 && h('div', { style: { fontSize: 11, color: V.sub, marginTop: 4 } }, sub.join(' · ')),
        hitDsh && h('div', { style: { fontSize: 11, color: V.warn, marginTop: 4 } },
          `峰值已触及 DSH 自动压缩点 ${n(dsh)}：这次是 DSH 兜的底，HK 没赶上。`));
    }

    // 运行记录摘要：卡片里只留一行，完整表格进弹窗，避免长任务把卡片撑长。
    function insightSummary(d) {
      const n = (x) => (typeof x === 'number' ? x.toLocaleString() : '—');
      const t = d.totals ?? {};
      const tb = tokenBreakdown(d.totals ?? {});
      const mem = d.memory;
      const wait = typeof t.userWaitMs === 'number' && t.userWaitMs > 0 ? ` · 等用户 ${dur(t.userWaitMs)}` : '';
      const memText = mem && (mem.injectedChars || mem.entriesReferenced)
        ? ` · 记忆注入 ${n(mem.injectedChars ?? 0)} 字符 · 引用 ${mem.entriesReferenced ?? 0} 条`
        : '';
      return `覆盖率 ${d.coverage}${d.source === 'archive' ? ' · 归档快照' : ''} · ${t.agents ?? 0} 个 Agent · ${n(t.totalTokens)} tokens${tb.rate != null ? ` · 缓存命中率 ${pct(tb.rate)}` : ''} · ${dur(t.activeDurationMs)} 活跃${wait}${memText}`;
    }

    // 运行记录：公共视图，活动任务弹窗与历史任务弹窗共用。
    function InsightView({ ins, onRefresh, showButton = true }) {
      const n = (x) => (typeof x === 'number' ? x.toLocaleString() : '—');
      const button = showButton && h('button', {
        style: S.btn(false),
        onClick: onRefresh,
      }, ins?.loading ? '读取中…' : (ins?.data ? '刷新运行记录' : '查看运行记录'));
      if (!ins) return button ? h('div', { style: { marginTop: 4 } }, button) : null;
      if (ins.loading) return h('div', { style: { marginTop: 4 } }, button, h('div', { style: { fontSize: 11, color: V.sub, marginTop: 4 } }, '读取会话统计…'));
      if (ins.error) return h('div', { style: { marginTop: 4 } }, button, h('div', { style: { fontSize: 11, color: V.err, marginTop: 4 } }, ins.error));
      const d = ins.data;
      if (!d) return h('div', { style: { marginTop: 4 } }, button, h('div', { style: { fontSize: 11, color: V.sub, marginTop: 4 } }, '暂无运行统计'));
      // 合计行：多 Agent 任务直接回答「这个任务一共花了多少」。轮次/步数/工具/token 求和；
      // 命中率用 totals 里按输入加权的值；墙钟取跨会话跨度（并行时对各行求和会重复计）。
      // 单 Agent 任务与唯一行完全重复，不显示。
      const agents = d.agents ?? [];
      const t = d.totals ?? {};
      const totalRow = agents.length > 1 && (() => {
        const tb = tokenBreakdown(t);
        const cell = { ...S.td, whiteSpace: 'nowrap', borderTop: `2px solid ${V.border}`, fontWeight: 600 };
        return h('tr', { key: '__totals__' },
          h('td', { style: cell }, '合计'),
          h('td', { style: cell }, '—'),
          h('td', { style: cell }, n(t.turns)),
          h('td', { style: cell }, n(t.steps)),
          h('td', { style: cell }, `${n(t.toolCalls)}${t.toolFailures ? `（失败 ${n(t.toolFailures)}）` : ''}`),
          h('td', { style: cell }, n(tb.uncached)),
          h('td', { style: cell }, n(tb.cacheRead)),
          h('td', { style: cell }, n(tb.output)),
          h('td', { style: cell }, pct(tb.rate)),
          h('td', { style: cell }, `${dur(t.activeDurationMs)} / ${dur(t.wallClockSpanMs)}${t.userWaitMs > 0 ? ` · 等用户 ${dur(t.userWaitMs)}` : ''}`));
      })();
      return h('div', { style: { marginTop: 4 } },
        button,
        h('div', { style: { fontSize: 11, color: d.coverage === 'complete' ? V.ok : V.warn, margin: '4px 0' } },
          insightSummary(d)),
        contextCostCard(d),
        h('table', { style: S.table },
          h('thead', null, h('tr', null, ['Agent', '模型', '轮次', '步数', '工具调用', '未缓存输入', '缓存读取', '输出', '缓存命中率', '耗时（活跃/墙钟）'].map((x) => h('th', { key: x, style: { ...S.th, position: 'sticky', top: 0, background: V.bg, zIndex: 1 } }, x)))),
          h('tbody', null, agents.map((a) => {
            const tb = tokenBreakdown(a);
            return h('tr', { key: a.label },
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, a.label),
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, `${a.provider || '—'}/${a.modelName || a.model || '—'}${a.reasoningEffort ? ` · ${a.reasoningEffort}` : ''}`),
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, n(a.turns)),
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, n(a.steps)),
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } },
                `${n(a.toolCalls)}${a.toolFailures ? `（失败 ${n(a.toolFailures)}）` : ''}`),
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, n(tb.uncached)),
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, n(tb.cacheRead)),
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, n(tb.output)),
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, pct(tb.rate)),
              h('td', { style: { ...S.td, whiteSpace: 'nowrap' } }, `${dur(a.activeDurationMs)} / ${dur(a.wallClockMs)}${a.userWaitMs > 0 ? ` · 等用户 ${dur(a.userWaitMs)}` : ''}`));
          }), totalRow)),
        agents.some((a) => a.userWaitMs > 0) && h('div', { style: { fontSize: 11, color: V.sub, marginTop: 4 } },
          '活跃不含 ask_user_question 等用户回答的时间；等用户等待单列在耗时旁。'),
        (d.notes ?? []).length > 0 && h('div', { style: { fontSize: 11, color: V.sub, marginTop: 4 } }, d.notes.join('；')));
    }

    // 资产同步预览：默认只勾选已跟踪修改/删除，新增文件默认不选，避免临时文件被提交。
    // 本地提交尚未推送时，工作区可能是干净的（三个列表全空）；此时允许「只推送」，
    // 否则按钮恒为禁用，面板无法把已提交的资产推到远端。
    function SyncPreviewModal({ state, busy, onToggle, onSelectSafe, onClose, onApply }) {
      if (!state) return null;
      const { data, selected } = state;
      const count = Object.values(selected).filter(Boolean).length;
      const ahead = data.ahead ?? 0;
      const behind = data.behind ?? 0;
      const pushOnly = count === 0 && ahead > 0;
      const inSync = count === 0 && ahead === 0;
      const row = (item) => h('label', {
        key: item.path,
        style: { display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 12, padding: '2px 0', cursor: 'pointer' },
      },
        h('input', {
          type: 'checkbox',
          checked: !!selected[item.path],
          onChange: () => onToggle(item.path),
          style: { marginTop: 2 },
        }),
        h('span', { style: { fontFamily: 'monospace', wordBreak: 'break-all', color: item.suspicious ? V.warn : V.text } },
          `${item.status} ${item.path}`),
        item.suspicious && h('span', { style: { color: V.warn, whiteSpace: 'nowrap' } }, '⚠ 临时/敏感'),
        item.large && h('span', { style: { color: V.warn, whiteSpace: 'nowrap' } }, '⚠ 大文件'));
      const section = (title, items, emptyText) => h('div', { style: { marginTop: 10 } },
        h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } }, `${title}（${items.length}）`),
        items.length > 0 ? items.map(row) : h('div', { style: { fontSize: 11, color: V.sub } }, emptyText));
      return h('div', { style: S.overlayBox, onClick: onClose },
        h('div', {
          style: { ...S.modal, width: 680, maxWidth: '94vw', maxHeight: '84vh', overflow: 'auto' },
          onClick: (e) => e.stopPropagation(),
        },
          h('div', { style: { ...S.hTitle, marginBottom: 4 } }, '提交并同步'),
          h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
            `分支 ${data.branch} · 已跟踪修改 ${data.tracked.length} · 新增 ${data.untracked.length} · 删除 ${data.deleted.length}` +
            (ahead > 0 ? ` · 本地领先 ${ahead} 个提交` : '') + (behind > 0 ? ` · 落后 ${behind} 个提交` : '')),
          h('div', { style: { fontSize: 12, color: pushOnly ? V.warn : V.sub } },
            pushOnly
              ? `工作区没有待提交文件，但有 ${ahead} 个本地提交还没推送；点下方按钮直接推送（不会再提交任何文件）。${behind > 0 ? ' 会先变基到远端最新再推送。' : ''}`
              : '默认不勾选新增文件；请确认没有日志、密钥、临时草稿后再提交。'),
          section('已跟踪修改', data.tracked, '无'),
          section('新增文件', data.untracked, '无'),
          section('删除', data.deleted, '无'),
          h('div', { style: { display: 'flex', gap: 8, justifyContent: 'space-between', alignItems: 'center', marginTop: 14 } },
            pushOnly ? h('span', null) : h('button', { style: S.btn(false), onClick: onSelectSafe }, '只选安全项'),
            h('div', { style: { display: 'flex', gap: 8 } },
              h('button', { style: S.btn(false), onClick: onClose }, '取消'),
              h('button', {
                style: S.btn(busy || inSync, true),
                disabled: busy || inSync,
                onClick: onApply,
              }, busy ? '同步中…' : pushOnly ? `推送 ${ahead} 个本地提交` : `提交所选并同步（${count}）`)))));
    }

    function Panel({ uiWorkspace }) {
      const [data, setData] = useState(null);
      const [loadError, setLoadError] = useState(null);
      const [branches, setBranches] = useState({}); // ws.id -> { repo: [branch] }
      const stateInFlight = useRef(false);
      // 工作区选择记忆：打开插件时恢复上次选择的工作区（而非列表第一个）
      const [lastWsId, setLastWsId] = useState(() => {
        try { return localStorage.getItem('harness-kit.lastWorkspaceId'); } catch { return null; }
      });
      const [wsId, setWsId] = useState(null);
      const [view, setView] = useState('main'); // main|config|activity
      const [config, setConfig] = useState(null);
      const [activity, setActivity] = useState(null);
      const [toasts, setToasts] = useState([]);
      const [expanded, setExpanded] = useState(() => new Set());
      const [insight, setInsight] = useState({}); // task -> { loading, data, error }
      const [histOpen, setHistOpen] = useState(false);
      const [histQuery, setHistQuery] = useState('');
      const [modal, setModal] = useState(null); // {name, desc, refs:[{path,name,kind}], pathDraft}
      const [claimModal, setClaimModal] = useState(null); // {tasks:[{task,status,updated,hint}], selected:Set}
      const [insightModal, setInsightModal] = useState(null); // 任务运行记录弹窗（活动/历史共用）
      const [syncPreview, setSyncPreview] = useState(null); // 资产同步预览 {data, selected}
      const [browse, setBrowse] = useState(null); // 参考材料浏览：{dir, parent, entries, selected, loading, error}
      const [uploading, setUploading] = useState(null); // {done,total} 本机上传进度
      const uploadBatch = useRef(null);
      const filePickRef = useRef(null);
      const [busy, setBusy] = useState(false);
      const [updateInfo, setUpdateInfo] = useState(null);
      const [updateChecking, setUpdateChecking] = useState(false);
      const [showUpdate, setShowUpdate] = useState(false);
      const [dismissedUpdate, setDismissedUpdate] = useState(() => {
        try { return localStorage.getItem('harness-kit.dismissedUpdate') || null; } catch { return null; }
      });
      // 工作区开通引导：null 不显示；'choice'|'new'|'open'。无工作区时自动进入 choice。
      const [obMode, setObMode] = useState(null);
      const [obPath, setObPath] = useState(''); // 「打开」被拒后转「新建」时预填的目录
      const tick = useRef(0);

      const toast = useCallback((text, okv = true) => {
        const id = ++tick.current;
        setToasts((ts) => [...ts, { id, text: String(text).slice(0, 500), ok: okv }]);
        // 成功 3s、失败 6s 自动消失；点击立即关闭
        setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== id)), okv ? 3000 : 6000);
      }, []);

      const fetchState = useCallback(() => {
        // 只有一次 state 请求在途：Windows 上 git/文件系统慢时，3s 轮询会叠加
        // 多个未完成请求，面板反而永远停在“加载中”。
        if (stateInFlight.current) return;
        stateInFlight.current = true;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15_000);
        fetch('/harness-kit/state', { cache: 'no-store', signal: controller.signal })
          .then(async (r) => {
            let j = {};
            try { j = await r.json(); } catch { /* 非 JSON 错误按 HTTP 状态处理 */ }
            if (!r.ok || !j.ok) throw new Error(j.error || `HTTP ${r.status}`);
            setData(j);
            setLoadError(null);
          })
          .catch((e) => {
            setLoadError(e?.name === 'AbortError' ? '请求超时（15s）' : String(e?.message || e));
          })
          .finally(() => {
            clearTimeout(timer);
            stateInFlight.current = false;
          });
      }, []);
      useEffect(() => {
        fetchState();
        const t = setInterval(fetchState, 3000);
        return () => clearInterval(t);
      }, [fetchState]);

      const checkUpdate = useCallback(async ({ notify = false } = {}) => {
        setUpdateChecking(true);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
          const r = await fetch('/harness-kit/update-check', { cache: 'no-store', signal: controller.signal });
          let j;
          try { j = await r.json(); } catch { throw new Error(`HTTP ${r.status}`); }
          if (!r.ok || !j.ok || !j.update) throw new Error(j.error || `HTTP ${r.status}`);
          setUpdateInfo(j.update);
          if (notify) {
            toast(j.update.updateAvailable
              ? `发现新版本 ${j.update.latest}（当前 ${j.update.current}），请到 Plugins → Harness Kit → Update 更新`
              : `已是最新版本 ${j.update.current ?? ''}`.trim(), true);
          }
          return j.update;
        } catch (e) {
          // 旧 Host 没有这个路由时不能一直停在“检查中”，明确显示检查失败。
          const failed = { ok: false, current: null, latest: null, updateAvailable: false, error: String(e?.message || e) };
          setUpdateInfo(failed);
          if (notify) toast(`更新检查失败：${failed.error}`, false);
          return failed;
        } finally {
          clearTimeout(timer);
          setUpdateChecking(false);
        }
      }, [toast]);
      useEffect(() => {
        checkUpdate();
        const timer = setInterval(checkUpdate, 60 * 60 * 1000);
        return () => clearInterval(timer);
      }, [checkUpdate]);
      useEffect(() => {
        if (updateInfo?.updateAvailable && updateInfo.latest !== dismissedUpdate) setShowUpdate(true);
      }, [updateInfo, dismissedUpdate]);
      const dismissUpdate = () => {
        const latest = updateInfo?.latest;
        if (latest) {
          setDismissedUpdate(latest);
          try { localStorage.setItem('harness-kit.dismissedUpdate', latest); } catch { /* ignore */ }
        }
        setShowUpdate(false);
      };
      // 新版本弹窗：每个版本只弹一次（横幅仍按原逻辑常驻到「知道了」）。
      const [updateModal, setUpdateModal] = useState(false);
      useEffect(() => {
        if (!updateInfo?.updateAvailable || !updateInfo.latest) return;
        const key = `harness-kit.updateModalShown.${updateInfo.latest}`;
        try {
          if (localStorage.getItem(key)) return;
          localStorage.setItem(key, new Date().toISOString());
        } catch { /* 无痕模式：本次会话弹一次即可 */ }
        setUpdateModal(true);
      }, [updateInfo?.updateAvailable, updateInfo?.latest]);

      const workspaces = data?.workspaces ?? [];
      // 解析顺序：显式选择 > 记忆的上次工作区 > 列表第一个（记忆值已从列表移除时自然回落）
      const ws = workspaces.find((w) => w.id === wsId)
        ?? workspaces.find((w) => w.id === lastWsId)
        ?? workspaces[0] ?? null;
      const selectWs = useCallback((id) => {
        setWsId(id);
        setLastWsId(id);
        try { localStorage.setItem('harness-kit.lastWorkspaceId', id); } catch { /* 无痕模式等场景静默 */ }
      }, []);

      // 无活动会话时的兜底：优先唤醒最近会话，无会话则开空白会话（保留草稿）
      const openFallbackSession = useCallback(async () => {
        if (!uiWorkspace || !ws) return false;
        const sessions = ws.sessions ?? [];
        const last = sessions[sessions.length - 1];
        try {
          if (last) { uiWorkspace.openSession(last.id); return true; }
          if (uiWorkspace.openWorkspace) { await uiWorkspace.openWorkspace(ws.id); return true; }
        } catch { /* 忽略，走提示 */ }
        return false;
      }, [ws, uiWorkspace]);

      const run = useCallback((line, retried = false) => {
        if (!ws) return;
        setBusy(true);
        fetch('/harness-kit/command', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspace: ws.id, line }),
        }).then((r) => r.json()).then(async (j) => {
          if (!j.ok && !retried && /没有活动会话/.test(j.error || '')) {
            toast('该工作区暂无活动会话，正在打开并重试…');
            setBusy(false);
            if (await openFallbackSession()) {
              setTimeout(() => run(line, true), 2500);
            } else {
              toast('请先在该工作区打开一个会话再操作', false);
            }
            return;
          }
          if (j.ok && j.sessionId && uiWorkspace?.openSession) {
            // 命令在某个会话里注入执行：直接切过去，让用户看到执行现场。
            // 走 unarchiveThenOpen：目标会话若被归档，直接 openSession 会被导航效应
            // 立刻清回空白「新会话」视图（归档会话在侧栏隐藏）。
            try {
              await unarchiveThenOpen(j.sessionId);
              dbgClient({ step: 'legacy-jump', ok: true, target: j.sessionId });
            } catch (e) {
              dbgClient({ step: 'legacy-jump', ok: false, target: j.sessionId, err: String(e?.message || e) });
            }
          }
          toast(j.ok
            ? `已发送到会话执行：${line}`
            : j.decision
              ? '需要你确认归档冲突：请在「需要你」中选择处理方式'
              : (j.error || '失败'), j.ok);
          setTimeout(fetchState, 600);
        }).catch((e) => toast(e.message, false)).finally(() => setBusy(false));
      }, [ws, toast, fetchState, openFallbackSession]);

      // 立项/快速修复：为任务开专属新会话（openWorkspace 在当前窗口直达新会话，
      // beforeOpen 同步拿到 sessionId），再把命令定向注入该会话——host 端轮询等
      // agent 就绪（≤15s），用户全程看到执行现场，侧栏也有新会话记录。
      // 打开失败/被取代则回落旧路径（注入最近活动会话）。
      const runFresh = useCallback(async (line) => {
        if (!ws) return;
        if (!uiWorkspace?.openWorkspace) { run(line); return; }
        setBusy(true);
        let sid = null;
        try { await uiWorkspace.openWorkspace(ws.id, (id) => { sid = id; }); } catch { /* 回落旧路径 */ }
        if (!sid) { run(line); return; }
        try {
          const j = await fetch('/harness-kit/command', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspace: ws.id, line, sessionId: sid }),
          }).then((r) => r.json());
          toast(j.ok ? `已发送到会话执行：${line}` : j.error || '失败', j.ok);
        } catch (e) { toast(e.message, false); }
        setBusy(false);
        setTimeout(fetchState, 600);
      }, [ws, uiWorkspace, run, toast, fetchState]);

      // 人工验收放行（面板按钮）：只写门禁记录（test-report PASS，人工放行），归档报告正文保留原判定。
      const approveHuman = useCallback(async (t) => {
        if (!ws) return;
        const who = ws.member?.slug ? `human:${ws.member.slug}` : 'human';
        const msg = `确认「${t.task}」人工验收通过？\n\n将写入 test-report PASS 门禁记录（${who}），`
          + '归档报告正文里的原判定会保留（门禁只读记录）。';
        const yes = typeof window !== 'undefined' && window.confirm ? window.confirm(msg) : true;
        if (!yes) return;
        setBusy(true);
        try {
          const j = await fetch('/harness-kit/approve', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspace: ws.id, task: t.task, note: '面板人工验收通过' }),
          }).then((r) => r.json());
          toast(j.ok ? `已记录人工验收：${t.task}（可归档）` : (j.error || '放行失败'), !!j.ok);
          if (j.ok) setTimeout(fetchState, 300);
        } catch (e) { toast(e.message, false); } finally { setBusy(false); }
      }, [ws, toast, fetchState]);

      const loadInsight = useCallback((t) => {
        if (!ws) return;
        setInsight((prev) => ({ ...prev, [t.task]: { loading: true } }));
        fetch(`/harness-kit/task-insight?workspace=${encodeURIComponent(ws.id)}&task=${encodeURIComponent(t.task)}`, { cache: 'no-store' })
          .then((r) => r.json())
          .then((j) => setInsight((prev) => ({ ...prev, [t.task]: { loading: false, data: j.ok ? j.metrics : null, error: j.ok ? null : j.error || '读取失败' } })))
          .catch((e) => setInsight((prev) => ({ ...prev, [t.task]: { loading: false, data: null, error: e.message } })));
      }, [ws]);

      const pullSync = useCallback(async () => {
        if (!ws) return;
        if (ws.sync?.layout === 'embedded') {
          toast('资产随工作区根仓库管理：在根仓库 git pull/push 即共享，面板同步不适用', false);
          return;
        }
        setBusy(true);
        toast('拉取远端…');
        try {
          const r = await fetch('/harness-kit/sync/apply', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspace: ws.id, mode: 'pull' }),
          });
          const j = await r.json();
          toast(j.text || (j.ok ? '拉取完成' : '拉取失败'), j.ok);
          setTimeout(fetchState, 800);
        } catch (e) {
          toast(e.message, false);
        } finally {
          setBusy(false);
        }
      }, [ws, toast, fetchState]);

      const openSyncPreview = useCallback(async () => {
        if (!ws) return;
        if (ws.sync?.layout === 'embedded') {
          toast('资产随工作区根仓库管理：在根仓库 git pull/push 即共享，面板同步不适用', false);
          return;
        }
        setBusy(true);
        try {
          const r = await fetch('/harness-kit/sync/preview', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspace: ws.id }),
          });
          const j = await r.json();
          if (!j.ok || !j.preview) { toast(j.text || j.error || '读取待提交文件失败', false); return; }
          const selected = {};
          for (const f of j.preview.tracked ?? []) selected[f.path] = true;
          for (const f of j.preview.deleted ?? []) selected[f.path] = true;
          for (const f of j.preview.untracked ?? []) selected[f.path] = false;
          setSyncPreview({ data: j.preview, selected });
        } catch (e) {
          toast(e.message, false);
        } finally {
          setBusy(false);
        }
      }, [ws, toast]);

      const toggleSyncPath = useCallback((path) => {
        setSyncPreview((prev) => prev ? { ...prev, selected: { ...prev.selected, [path]: !prev.selected[path] } } : prev);
      }, []);

      const selectSafeSync = useCallback(() => {
        setSyncPreview((prev) => {
          if (!prev) return prev;
          const selected = {};
          const safeDir = /^(deliverables|specs|memory|tasks)\//;
          for (const f of prev.data.tracked ?? []) selected[f.path] = true;
          for (const f of prev.data.deleted ?? []) selected[f.path] = true;
          for (const f of prev.data.untracked ?? []) {
            selected[f.path] = !f.suspicious && !f.large && safeDir.test(f.path);
          }
          return { ...prev, selected };
        });
      }, []);

      const applySync = useCallback(async () => {
        if (!ws || !syncPreview) return;
        const paths = Object.entries(syncPreview.selected).filter(([, v]) => v).map(([p]) => p);
        // 没有勾选文件但本地领先远端：只推送（宿主传空数组 → 跳过提交，直接 pull+push）。
        const ahead = syncPreview.data?.ahead ?? 0;
        if (paths.length === 0 && ahead === 0) { toast('请选择至少一个文件', false); return; }
        setBusy(true);
        try {
          const r = await fetch('/harness-kit/sync/apply', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspace: ws.id, mode: 'commit', paths }),
          });
          const j = await r.json();
          toast(j.text || (j.ok ? '同步完成' : '同步失败'), j.ok);
          if (j.ok) setSyncPreview(null);
          setTimeout(fetchState, 800);
        } catch (e) {
          toast(e.message, false);
        } finally {
          setBusy(false);
        }
      }, [ws, syncPreview, toast, fetchState]);

      // 参考材料浏览：打开/进入目录（宿主无文件选择器，走 /harness-kit/browse 列举；可跨目录多选）
      const browseInto = useCallback(async (dir) => {
        if (!ws) return;
        setBrowse((b) => ({ ...(b ?? {}), dir, loading: true, error: null }));
        try {
          const r = await fetch(`/harness-kit/browse?workspace=${encodeURIComponent(ws.id)}&dir=${encodeURIComponent(dir)}`, { cache: 'no-store' });
          const j = await r.json();
          if (!j.ok) setBrowse((b) => ({ ...(b ?? {}), dir, loading: false, error: j.error || '列举失败' }));
          else setBrowse((b) => ({ dir: j.dir, parent: j.parent, entries: j.entries, loading: false, error: null, selected: b?.selected ?? [] }));
        } catch (e) {
          setBrowse((b) => ({ ...(b ?? {}), dir, loading: false, error: e.message }));
        }
      }, [ws]);

      const loadBranches = useCallback(() => {
        if (!ws) return;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        fetch(`/harness-kit/branches?workspace=${encodeURIComponent(ws.id)}`, { cache: 'no-store', signal: controller.signal })
          .then((r) => r.json())
          .then((j) => {
            if (j.ok) setBranches((prev) => ({ ...prev, [ws.id]: j.branches ?? {} }));
          })
          .catch(() => { /* 分支清单非关键路径；加载失败不阻塞立项 */ })
          .finally(() => clearTimeout(timer));
      }, [ws]);

      const startTaskModal = useCallback(() => {
        if (!config?.member) {
          setView('config');
          toast('请先在「设置 → 基础 → 成员」里设置成员名，再新建任务', false);
          return;
        }
        uploadBatch.current = null;
        setUploading(null);
        setBrowse(null);
        setModal({ name: '', desc: '', refs: [], pathDraft: '' });
        loadBranches();
      }, [loadBranches, config?.member]);

      const addRefs = useCallback((items) => {
        setModal((prev) => {
          if (!prev) return prev;
          const refs = [...(prev.refs ?? [])];
          for (const item of items ?? []) {
            const entry = typeof item === 'string' ? { path: item, kind: 'file' } : item;
            const p = String(entry?.path ?? '').trim().replace(/\\/g, '/');
            if (!p || refs.some((r) => r.path === p)) continue;
            refs.push({ path: p, name: entry.name || refName(p), kind: entry.kind || 'file' });
          }
          return { ...prev, refs };
        });
      }, []);

      const removeRef = useCallback((p) => {
        setModal((prev) => (prev ? { ...prev, refs: (prev.refs ?? []).filter((r) => r.path !== p) } : prev));
      }, []);

      // 本机文件：浏览器直接上传到 Host 暂存区，再作为普通 --file 路径参与立项。
      const uploadFiles = useCallback(async (fileList) => {
        const files = [...(fileList ?? [])];
        if (!ws || files.length === 0) return;
        const baseCount = modal?.refs?.length ?? 0;
        if (baseCount + files.length > MATERIAL_MAX_FILES) {
          toast(`参考材料最多 ${MATERIAL_MAX_FILES} 项；大量图片请放进工作区目录后按「目录」引用`, false);
          return;
        }
        const oversized = files.find((f) => (f.size || 0) > MATERIAL_MAX_FILE_BYTES);
        if (oversized) {
          toast(`文件「${oversized.name}」${humanSize(oversized.size)}，超过单文件 ${humanSize(MATERIAL_MAX_FILE_BYTES)} 上限`, false);
          return;
        }
        const totalBytes = files.reduce((n, f) => n + (f.size || 0), 0);
        if (totalBytes > MATERIAL_MAX_BYTES) {
          toast(`本次上传合计 ${humanSize(totalBytes)}，超过 ${humanSize(MATERIAL_MAX_BYTES)} 上限`, false);
          return;
        }
        if (!uploadBatch.current) uploadBatch.current = newBatchId();
        const batch = uploadBatch.current;
        setUploading({ done: 0, total: files.length });
        try {
          for (const [i, file] of files.entries()) {
            const r = await fetch(`/harness-kit/stage?workspace=${encodeURIComponent(ws.id)}&batch=${encodeURIComponent(batch)}&name=${encodeURIComponent(file.name)}`, {
              method: 'POST',
              headers: { 'content-type': file.type || 'application/octet-stream' },
              body: file,
            });
            const j = await r.json().catch(() => ({}));
            if (!r.ok || !j.ok) throw new Error(j.error || `上传失败（HTTP ${r.status}）`);
            setModal((prev) => (prev ? {
              ...prev,
              refs: [...(prev.refs ?? []), { path: j.path, name: j.name, kind: 'upload', size: j.size }],
            } : prev));
            setUploading({ done: i + 1, total: files.length });
          }
          toast(`已上传 ${files.length} 个文件；立项时会拷入任务 inputs/`, true);
        } catch (e) {
          toast(`上传中断：${e.message}`, false);
        } finally {
          setUploading(null);
        }
      }, [ws, modal?.refs?.length, toast]);

      const closeTaskModal = useCallback(() => {
        if (ws && uploadBatch.current) {
          fetch(`/harness-kit/stage?workspace=${encodeURIComponent(ws.id)}&batch=${encodeURIComponent(uploadBatch.current)}`, { method: 'DELETE' })
            .catch(() => {});
        }
        uploadBatch.current = null;
        setUploading(null);
        setModal(null);
        setBrowse(null);
      }, [ws]);

      // 目录选择：Desktop 快速路径优先，退回 uiWorkspace 服务，均不可用时由用户手填
      const pickDirectory = useCallback(async () => {
        try {
          const picker = globalThis.__DSH_DIRECTORY_PICKER__;
          if (picker?.pick) return await picker.pick();
          if (uiWorkspace?.pickDirectory) return await uiWorkspace.pickDirectory();
        } catch { /* 用户取消或宿主不支持 */ }
        return null;
      }, [uiWorkspace]);

      // 面板化初始化入口（配置视图：重跑初始化 / 添加子工程）
      const runInitPanel = useCallback((payload, okMsg) => {
        if (!ws) return;
        setBusy(true);
        fetch('/harness-kit/workspace/init', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspace: ws.id, ...payload }),
        }).then((r) => r.json()).then((j) => {
          toast(j.ok ? (okMsg ?? '初始化完成') : j.error || '操作失败', j.ok);
          if (j.ok) {
            fetch(`/harness-kit/config?workspace=${encodeURIComponent(ws.id)}`, { cache: 'no-store' })
              .then((r) => r.json()).then((c) => setConfig(c.ok ? c : null)).catch(() => {});
            setTimeout(fetchState, 800);
          }
        }).catch((e) => toast(e.message, false)).finally(() => setBusy(false));
      }, [ws, toast, fetchState]);

      // 任务级跳转（2026-11-12 人裁决第三版）：仅当任务有 session 绑定记录、
      // 且该会话仍在本机工作区列表中，才允许「继续会话」——点击 openSession 直达窗口。
      // 其余情况（无记录 / 会话不在本机）一律不提供入口：不支持接管别人的任务。
      const hasLiveSession = (t) => !!t?.sessionId && (ws?.sessions ?? []).some((s) => s.id === t.sessionId);
      // 临时排障（2026-11-13）：把跳转链路关键步骤回报到 host，落盘 /tmp/hk-command-debug.log
      const dbgClient = (obj) => {
        try {
          fetch('/harness-kit/debug-log', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify(obj),
          }).catch(() => { });
        } catch { /* 排障回报失败不阻断 */ }
      };
      // 跳转到绑定会话前的统一准备：归档会话被选中会被导航效应立刻清回空白「新会话」视图
      // 且从侧栏隐藏（2026-11-13 定位的「跳转后只见空白新对话窗」根因），故先幂等取消归档，
      // 稍等列表快照刷新再跳转。对未归档会话是无害空操作。
      const unarchiveThenOpen = async (sessionId) => {
        if (!uiWorkspace?.openSession || !sessionId) return;
        await uiWorkspace.unarchiveSession?.(sessionId)?.catch?.(() => { });
        await new Promise((r) => setTimeout(r, 200));
        uiWorkspace.openSession(sessionId);
      };

      const jumpTask = useCallback((t) => {
        if (!uiWorkspace) return toast('界面未提供工作区操作能力', false);
        if (!hasLiveSession(t)) return toast('该任务在本机没有可继续的会话', false);
        unarchiveThenOpen(t.sessionId)
          .then(() => toast(`已打开「${t.task}」的会话`))
          .catch((e) => toast(`打开会话失败：${e?.message || e}`, false));
      }, [ws, uiWorkspace, toast]);

      // 任务动作（继续推进/归档）定向执行：有本机存活绑定会话时，命令定向注入绑定会话、
      // 跳转也直达绑定会话——命令目标=跳转目标=绑定会话，避免旧路径「最近活动会话」启发式
      // 把命令打进别的会话、再跳到用户意料之外的窗口。无存活绑定时回落旧 run()。
      const runTask = useCallback((t) => {
        const line = t?.action?.line;
        if (!ws || !line) return;
        const directed = hasLiveSession(t);
        dbgClient({ step: 'runTask', task: t?.task, directed, bound: t?.sessionId ?? null,
          wsSessions: (ws.sessions ?? []).map((s) => s.id) });
        // 2026-12-09：绑定会话不在线时不再回落到「当前窗口」——那正是把 /hk-archive
        // 打进别的会话、Spec/Memory 收尾剧本跟错窗口的路径。改为先打开绑定会话再执行；
        // 真正没有绑定的老任务才沿用当前会话（归档时由 if-unbound 补登记）。
        if (!directed && !t?.sessionId) { run(line); return; }
        setBusy(true);
        const post = (attempt) => fetch('/harness-kit/command', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspace: ws.id, line, sessionId: t.sessionId }),
        }).then((r) => r.json()).then((j) => {
          // 刚打开（取消归档后重开）的会话可能还没注册成 live agent：等一次再重试。
          if (!j.ok && attempt > 0 && String(j.error ?? '').includes('尚未就绪')) {
            return new Promise((r) => setTimeout(r, 800)).then(() => post(attempt - 1));
          }
          return j;
        });
        const ready = directed
          ? Promise.resolve()
          : unarchiveThenOpen(t.sessionId).then(() => new Promise((r) => setTimeout(r, 600)));
        ready.then(() => post(directed ? 0 : 1)).then(async (j) => {
          dbgClient({ step: 'resp', ok: !!j.ok, sid: j.sessionId ?? null, err: j.error ?? null });
          if (j.ok && uiWorkspace?.openSession) {
            try {
              await unarchiveThenOpen(t.sessionId);
              dbgClient({ step: 'jump', ok: true, target: t.sessionId });
            } catch (e) {
              dbgClient({ step: 'jump', ok: false, target: t.sessionId, err: String(e?.message || e) });
            }
          }
          toast(j.ok
            ? `已发送到会话执行：${line}`
            : j.decision
              ? '需要你确认归档冲突：请在「需要你」中选择处理方式'
              : (j.error || '失败'), j.ok);
          setTimeout(fetchState, 600);
        }).catch((e) => toast(e.message, false)).finally(() => setBusy(false));
      }, [ws, uiWorkspace, run, toast, fetchState]);

      // 工作区配置预载：成员名是新建任务门禁，面板加载与切区时都要拿到。
      useEffect(() => {
        if (!ws) { setConfig(null); return; }
        fetch(`/harness-kit/config?workspace=${encodeURIComponent(ws.id)}`, { cache: 'no-store' })
          .then((r) => r.json()).then((j) => setConfig(j.ok ? j : null)).catch(() => setConfig(null));
      }, [ws?.id]);
      // 认领迁移（②）：设置成员名后，若遗留看板里有本机证据的进行中任务，弹窗引导迁入本人分片。
      useEffect(() => {
        const candidates = ws?.claimCandidates ?? [];
        if (!ws || !config?.member || candidates.length === 0) { setClaimModal(null); return; }
        const key = `harness-kit.claimPrompted.${ws.id}.${config.member.slug}`;
        try {
          if (localStorage.getItem(key)) return;
        } catch { /* 无痕模式：每次进面板都提示一次也可接受 */ }
        setClaimModal({ tasks: candidates, selected: new Set(candidates.map((t) => t.task)) });
      }, [ws?.id, config?.member?.slug, JSON.stringify((ws?.claimCandidates ?? []).map((t) => t.task))]);
      const dismissClaimModal = useCallback((remember = true) => {
        if (remember && ws && config?.member) {
          try { localStorage.setItem(`harness-kit.claimPrompted.${ws.id}.${config.member.slug}`, new Date().toISOString()); } catch { /* ignore */ }
        }
        setClaimModal(null);
      }, [ws, config?.member?.slug]);
      // 进入配置/动态视图时拉数据
      useEffect(() => {
        if (!ws) return;
        if (view === 'config') {
          fetch(`/harness-kit/config?workspace=${encodeURIComponent(ws.id)}`, { cache: 'no-store' })
            .then((r) => r.json()).then((j) => setConfig(j.ok ? j : null)).catch(() => setConfig(null));
        } else if (view === 'activity') {
          fetch(`/harness-kit/activity?workspace=${encodeURIComponent(ws.id)}`, { cache: 'no-store' })
            .then((r) => r.json()).then((j) => setActivity(j.ok ? j.entries : [])).catch(() => setActivity([]));
        }
      }, [view, ws?.id]);

      const liveSession = (ws?.sessions ?? []).some((s) => s.live);

      // ---------- 顶栏 ----------
      const syncMeta = withLayout(SYNC_META[ws?.sync?.state] ?? SYNC_META.checking, ws?.sync);
      const header = h('div', { style: S.header },
        h('span', { style: S.hTitle }, 'Harness'),
        workspaces.length > 1 && h('select', {
          style: S.select, value: ws?.id ?? '', onChange: (e) => selectWs(e.target.value),
        }, workspaces.map((w) => h('option', { key: w.id, value: w.id }, w.title || w.id))),
        ws && h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: V.sub }, title: ws.sync?.checkedAt ? `检查于 ${new Date(ws.sync.checkedAt).toLocaleTimeString()}` : '' },
          h('span', { style: S.syncDot(syncMeta.color), className: ws.sync?.state === 'checking' ? 'hk-sync-checking' : undefined }),
          syncMeta.label,
          ws.sync?.state === 'behind' && ` ${ws.sync.behind}↓`,
          ws.sync?.state === 'diverged' && ` ${ws.sync.behind}↓${ws.sync.ahead}↑`),
        ws && updateInfo?.updateAvailable && h('button', {
          style: { ...S.btn(false), fontSize: 12, color: V.brand },
          title: `Harness Kit 最新 ${updateInfo.latest}，当前 ${updateInfo.current}`,
          onClick: () => setShowUpdate(true),
        }, `↑ ${updateInfo.latest} 可用`),
        // embedded（.harness 随工作区根仓库管理）：同步对象是根仓库，面板不能替用户动代码仓库，
        // 不提供「立即同步」（旧版点了只会得到"/hk-sync 不适用"报错）；提示由注意力项给出。
        ws && ws.sync?.layout !== 'embedded' && h('span', { style: { display: 'inline-flex', gap: 6 } },
          h('button', { style: S.btn(busy), disabled: busy, onClick: pullSync }, '拉取'),
          h('button', { style: S.btn(busy), disabled: busy, onClick: openSyncPreview }, '提交并同步')),
        h('span', { style: { flex: 1 } }),
        h('button', { style: { ...S.btn(false), fontSize: 12 }, title: '新建 / 打开工作区', onClick: () => setObMode('choice') }, '＋ 工作区'),
        ws && h('button', { style: S.iconBtn, title: '新建任务', onClick: startTaskModal }, '＋'),
        ws && h('button', { style: S.iconBtn, title: '团队', onClick: () => setView(view === 'activity' ? 'main' : 'activity') }, '🕘'),
        ws && h('button', { style: S.iconBtn, title: '工作区', onClick: () => setView(view === 'config' ? 'main' : 'config') }, '⚙'),
        h('button', { style: S.iconBtn, title: '刷新', onClick: fetchState }, '⟳'),
      );

      if (!data) {
        return h('div', { style: S.wrap, className: 'hk-root' }, header, h('div', { style: S.body },
          h('div', { style: S.empty },
            loadError ? `加载失败：${loadError}` : '加载中…',
            loadError && h('button', { style: { ...S.btn(false), marginTop: 10 }, onClick: fetchState }, '重试'))));
      }

      // ---------- 工作区开通引导（无工作区自动进入；顶栏「＋ 工作区」随时可开） ----------
      const obActive = obMode ?? (workspaces.length === 0 ? 'choice' : null);
      if (obActive) {
        return h('div', { style: S.wrap, className: 'hk-root' }, header, h('div', { style: S.body },
          h(OnboardView, {
            mode: obActive,
            setMode: setObMode,
            canClose: workspaces.length > 0,
            onClose: () => setObMode(null),
            uiWorkspace, toast, busy, setBusy, pickDirectory,
            initialPath: obPath,
            onDone: (id) => { if (id) selectWs(id); fetchState(); },
            onSwitchToNew: (p) => { setObPath(p); setObMode('new'); },
          })),
          h('div', { style: S.toastWrap },
            toasts.map((tst) => h('div', {
              key: tst.id, style: S.toast(tst.ok),
              onClick: () => !tst.ok && setToasts((ts) => ts.filter((x) => x.id !== tst.id)),
            }, tst.text))));
      }

      // ---------- 配置视图 ----------
      const saveConfig = (patch, okMsg) => {
        setBusy(true);
        fetch('/harness-kit/config', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspace: ws.id, patch }),
        }).then((r) => r.json()).then((j) => {
          toast(j.ok ? okMsg : j.error || '保存失败', j.ok);
          if (j.ok) {
            // 成员名保存后立刻刷新主面板状态：新建任务门禁、泳道锚点与认领弹窗都依赖它。
            if (patch?.member !== undefined) setTimeout(fetchState, 300);
            fetch(`/harness-kit/config?workspace=${encodeURIComponent(ws.id)}`, { cache: 'no-store' })
              .then((r) => r.json()).then((c) => setConfig(c.ok ? c : null)).catch(() => {});
          }
        }).catch((e) => toast(e.message, false)).finally(() => setBusy(false));
      };

      if (view === 'config') {
        return h('div', { style: S.wrap, className: 'hk-root' }, header, h('div', { style: S.body },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, margin: '12px 0' } },
            h('button', { style: S.iconBtn, onClick: () => setView('main') }, '←'),
            h('span', { style: S.hTitle }, `工作区 · ${ws.title || ws.id}`)),
          !config ? h('div', { style: S.empty }, '加载中…') : h(ConfigView, { config, syncMeta, ws, busy, saveConfig, runInit: runInitPanel, onOrchestrate: () => run('/hk-init'), catalog: config.catalog ?? [], toast, updateInfo, updateChecking, onCheckUpdate: checkUpdate, onShowUpdate: () => setShowUpdate(true), onRefresh: () => { fetch(`/harness-kit/config?workspace=${encodeURIComponent(ws.id)}`, { cache: 'no-store' }).then((r) => r.json()).then((c) => setConfig(c.ok ? c : null)).catch(() => {}); fetchState(); } }),
        ), h('div', { style: S.toastWrap }, toasts.map((tst) => h('div', { key: tst.id, style: S.toast(tst.ok), onClick: () => !tst.ok && setToasts((ts) => ts.filter((x) => x.id !== tst.id)) }, tst.text))));
      }

      // ---------- 团队动态视图 ----------
      if (view === 'activity') {
        const groups = {};
        for (const e of activity ?? []) {
          const day = (e.at || '').split(' ')[0] || '未知日期';
          (groups[day] = groups[day] ?? []).push(e);
        }
        let content;
        if (activity === null) content = h('div', { style: S.empty }, '加载中…');
        else if (activity.length === 0) content = h('div', { style: S.empty }, '资产仓库暂无提交记录（本地模式或无 git）');
        else {
          content = Object.keys(groups).sort().reverse().map((day) => {
            const rows = groups[day].map((e, i) => h('div', { key: i, style: S.actRow },
              h('span', { style: S.avatar }, (e.author || '?').slice(0, 1).toUpperCase()),
              h('div', null,
                h('div', null, h('b', null, e.author), ' · ', e.subject),
                h('div', { style: { fontSize: 11, color: V.sub } }, (e.at || '').split(' ')[1] ?? '', ' · ', e.hash))));
            return h('div', { key: day }, h('div', { style: S.day }, day), rows);
          });
        }
        return h('div', { style: S.wrap, className: 'hk-root' }, header, h('div', { style: S.body },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, margin: '12px 0' } },
            h('button', { style: S.iconBtn, onClick: () => setView('main') }, '←'),
            h('span', { style: S.hTitle }, `团队 · ${ws.title || ws.id}`)),
          content));
      }

      // ---------- 主视图 ----------
      const active = ws.tasks.filter((t) => t.lane !== 'done');
      // 历史任务板：按「上次活动」时间倒序（最新完成在前）
      const done = ws.tasks.filter((t) => t.lane === 'done')
        .sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
      const histRows = done.filter((t) => !histQuery || t.task.toLowerCase().includes(histQuery.toLowerCase()));

      const primaryOf = (t) => {
        const a = t.action;
        // 用户裁决（2026-11-12 第三版）：「继续会话」仅对本机存在绑定会话的任务出现；
        // 无会话的任务不显示跳转按钮（不支持接管他人任务），归档/继续推进不受影响。
        const sessionBtn = { label: '继续会话', onClick: () => jumpTask(t), primary: true };
        if (a.kind === 'wait') return hasLiveSession(t) ? sessionBtn : null;
        if (a.kind === 'archive') return { label: '归档', onClick: () => runTask(t), primary: true };
        if (a.kind === 'apply') return hasLiveSession(t) ? sessionBtn : null;
        // 用户裁决（2026-11-12）：历史任务不需要重开按钮
        if (a.kind === 'reopen') return null;
        return { label: '继续推进', onClick: () => runTask(t), primary: true };
      };

      const card = (t) => {
        const cur = t.progress.current >= 0 ? t.progress.stages[t.progress.current] : null;
        const open = expanded.has(t.task);
        const primary = primaryOf(t);
        return h('div', { key: t.task, style: S.card, onClick: () => setExpanded((s) => { const n = new Set(s); n.has(t.task) ? n.delete(t.task) : n.add(t.task); return n; }) },
          h('div', { style: S.cardTitle },
            t.task,
            t.profile && t.profile !== '—' && h('span', { style: S.capsule }, t.profile)),
          h('div', { style: S.statusLine },
            t.status === 'AWAITING_ARCHIVE' ? '已完成' : cur ? `${cur.kind === 'approval' ? '⛔ ' : ''}${stageLabel(cur.name)}` : '—',
            ' · ', relDay(t.updated),
            // 头像放在认领人名字前：有头像用头像，无头像用名首字母
            t.claimer && h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 3, marginLeft: 4, verticalAlign: 'middle' } },
              '·',
              t.ownerSlug && ws.avatars?.[t.ownerSlug]
                ? h('img', {
                    src: `/harness-kit/member-avatar?workspace=${encodeURIComponent(ws.id)}&slug=${encodeURIComponent(t.ownerSlug)}&v=${ws.avatars[t.ownerSlug].v}`,
                    title: `认领人：${t.claimer}（${t.ownerSlug}）`,
                    style: { width: 14, height: 14, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 },
                  })
                : h('span', { style: { ...S.avatar, width: 14, height: 14, fontSize: 9 }, title: `认领人：${t.claimer}${t.ownerSlug ? `（${t.ownerSlug}）` : ''}` }, t.claimer.slice(0, 1).toUpperCase()),
              t.claimer),
            // M2：slot 开发的任务打槽位标记（主树任务不打，保持默认形态干净）
            (() => {
              const w = t.workspace && Object.values(t.workspace).find((x) => x.placement !== 'main');
              return w ? ` · 🗂 ${w.placement}` : '';
            })(),
            // TE 环境持有者标记（串行租约）
            t.teHolder ? ' · 🧪TE环境' : ''),
          h(Dots, { stages: t.progress.stages.map((s, i) => ({ ...s, current: i === t.progress.current })) }),
          // 圆点与看板 Apply 链同源：链原文贴出便于对照（绿✅ 蓝▶当前 灰…待做 红⛔阻塞 空心—跳过）
          t.apply && t.apply !== '—' && t.apply !== '已归档'
            && h('div', { style: { fontSize: 11, color: V.sub, marginTop: 3 } }, t.apply),
          h('div', { style: { ...S.actions, position: 'relative' }, onClick: (e) => e.stopPropagation() },
            primary && h('button', { style: S.btn(primary.disabled || busy, primary.primary), disabled: primary.disabled || busy, onClick: primary.onClick }, primary.label),
            // 待归档任务：人工验收兜底（写门禁记录，不改报告正文；归档时门禁只看记录）
            t.status === 'AWAITING_ARCHIVE' && h('button', {
              style: { ...S.btn(busy), padding: '4px 10px', fontSize: 11 },
              disabled: busy,
              title: '写入「人工验收通过」门禁记录（test-report PASS，人工放行）；归档报告正文保留原判定',
              onClick: () => approveHuman(t),
            }, '人工验收通过'),
          ),
          open && h('div', { style: S.detail, onClick: (e) => e.stopPropagation() },
            h('div', null, h('b', null, '状态：'), t.status, '　', h('b', null, '分支：'), t.branch),
            // M2 工作区分配（本机）：主工作树 or 池化 slot
            t.workspace && h('div', null, h('b', null, '工作区：'),
              Object.entries(t.workspace).map(([repo, w], i) => h('span', { key: repo, title: w.branch ? `${w.branch} ← ${w.base}` : '' },
                i > 0 && '；',
                `${repo} → ${w.placement === 'main' ? '主工作树' : w.placement}`,
                w.branch ? `（${w.branch}）` : ''))),
            t.apply && t.apply !== '—' && h('div', null, h('b', null, 'Apply：'), t.apply),
            t.progress.deliverables.length > 0 && h('div', null, h('b', null, '产物：'), t.progress.deliverables.join('、')),
            t.hint && t.hint !== '—' && h('div', null, h('b', null, '续接：'), t.hint),
            (() => {
              const ins = insight[t.task];
              return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 6 } },
                h('button', {
                  style: { ...S.btn(!!ins?.loading), padding: '2px 10px', fontSize: 11 },
                  disabled: !!ins?.loading,
                  onClick: () => { setInsightModal(t); loadInsight(t); },
                }, ins?.loading ? '读取运行记录…' : '查看运行记录'),
                ins?.data && h('span', { style: { fontSize: 11, color: V.sub } }, insightSummary(ins.data)),
                ins?.error && h('span', { style: { fontSize: 11, color: V.err } }, ins.error));
            })(),
            t.progress.pendingApproval && h('div', { style: { color: V.warn } }, `⛔ ${t.progress.pendingApproval} 等待人工审批（在会话中答复，并写入通过标记）`)),
        );
      };

      // 立项门槛与原因：中文等非法任务名 / 缺描述 / 上传中都会禁用「立项」，
      // 这里把原因显式写在按钮旁，不让用户对着灰色按钮猜。
      const taskNameErr = modal ? taskNameError(modal.name) : '';
      const createBlockedReason = !(modal?.desc ?? '').trim() ? '请先填写一句话需求描述'
        : taskNameErr ? taskNameErr
          : uploading ? '参考材料上传中，请稍候…'
            : busy ? '正在处理上一步…' : '';

      return h('div', { style: S.wrap, className: 'hk-root' }, header,
        h('div', { style: S.body },
          updateInfo?.updateAvailable && showUpdate && h('div', {
            style: {
              marginTop: 12, padding: '8px 12px', borderRadius: 8,
              border: `1px solid color-mix(in srgb, ${V.brand} 35%, transparent)`,
              background: `color-mix(in srgb, ${V.brand} 10%, transparent)`,
              display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 12,
            },
          },
            h('span', null, '⬆'),
            h('div', { style: { flex: 1, minWidth: 220 } },
              h('div', null, `Harness Kit 有新版本 ${updateInfo.latest}（当前 ${updateInfo.current}）`),
              h('div', { style: { fontSize: 11, color: V.sub, marginTop: 2 } },
                '请到 Plugins → Harness Kit → Update 更新。')),
            h('a', {
              href: 'https://github.com/LaoLiang-agent/HarnessKit/releases',
              target: '_blank', rel: 'noreferrer',
              style: { color: V.brand, fontSize: 11 },
            }, '查看更新说明'),
            h('button', { style: S.btn(false), onClick: dismissUpdate }, '知道了')),
          // 初始化进行中横幅（2026-11-17）：页面中途关掉/重开后依旧可见，防止无感知重复初始化
          ws?.init && !ws.init.done && h('div', { style: { ...S.attn('warn'), marginTop: 12 } },
            h('span', null, '🔧'),
            h('span', { style: { flex: 1 } },
              `工作区初始化进行中：${ws.init.stage}${ws.init.detail ? ` — ${ws.init.detail}` : ''}` +
              `（已耗时 ${Math.max(0, Math.round((Date.now() - (ws.init.startedAt || Date.now())) / 1000))}s；刷新页面不影响，完成后自动消失）`)),
          // 「需要你」注意力条
          ws.attention.length > 0 && h('div', { style: { marginTop: 12 } },
            ws.attention.map((a, i) => h('div', { key: i, style: S.attn(a.level) },
              h('span', null, a.level === 'block' ? '🔴' : '🟠'),
              h('span', { style: { flex: 1 } }, a.text),
              a.jump && (() => { const t = a.task && active.concat(done).find((x) => x.task === a.task); return t && hasLiveSession(t)
                ? h('button', { style: S.btn(busy, true), disabled: busy, onClick: () => jumpTask(t) }, '继续会话')
                : null; })(),
              // 结构化决策点选项（外来分支占用等）：可点按钮直接重跑对应命令
              (a.options ?? []).map((o) => h('button', {
                key: o.label, style: S.btn(busy, !o.primary), disabled: busy,
                title: o.line, onClick: () => run(o.line),
              }, o.label)),
              a.line && h('button', { style: S.btn(busy, true), disabled: busy, onClick: () => run(a.line) }, '处理'),
              a.init && h('button', { style: S.btn(busy, true), disabled: busy, onClick: () => run('/hk-init') }, '运行初始化编排'),
              a.sync && h('button', { style: S.btn(busy, false), disabled: busy, onClick: pullSync }, '拉取远端'),
              a.sync && h('button', { style: S.btn(busy, true), disabled: busy, onClick: openSyncPreview }, '提交并同步'),
            ))),
          // 成员名未设置：新建任务被内核/面板双重门禁阻断，常驻引导设置。
          !config?.member && h('div', { style: { ...S.attn('warn'), marginTop: 12 } },
            h('span', null, '👤'),
            h('span', { style: { flex: 1 } }, '尚未设置成员名：任务看板将按成员分片归档，请先设置后再新建任务。'),
            h('button', { style: S.btn(busy, true), disabled: busy, onClick: () => setView('config') }, '去设置')),
          // 成员泳道（②）：本人第一行 → 其他成员按活跃度 → 未分配垫底；行内仍按 规划/实施/待归档 分列。
          active.length === 0
            ? h('div', { style: S.empty },
                h('div', { style: { fontSize: 28, marginBottom: 8 } }, '🛠'),
                h('div', null, '还没有进行中的任务'),
                h('button', { style: { ...S.btn(false, true), marginTop: 10 }, onClick: startTaskModal }, '立一个新项'))
            : (ws.lanes ?? []).map((group) => {
                const ts = group.tasks.filter((t) => t.lane !== 'done');
                if (ts.length === 0 && !group.mine) return null;
                return h('div', { key: group.kind ?? group.slug ?? 'lane', style: { marginTop: 12 } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 } },
                    h('span', { style: { fontSize: 12, fontWeight: 700, color: group.mine ? V.brand : group.unassigned ? V.sub : V.text } },
                      group.mine ? `我的看板 · ${group.display}` : group.unassigned ? '未分配 / 历史遗留' : group.display),
                    h('span', { style: { fontSize: 11, color: V.sub } }, `${ts.length} 个进行中`),
                    group.kind === 'others' && h('span', { style: { fontSize: 11, color: V.idle } }, '（成员归属见卡片头像/名字）'),
                    group.unassigned && h('span', { style: { fontSize: 11, color: V.idle } }, '（旧版单一 board.md；认领后迁入个人分片）')),
                  h('div', { style: S.lanes },
                    LANES.map((lane) => {
                      const laneTasks = ts.filter((t) => t.lane === lane.id);
                      return h('div', { key: lane.id, style: S.lane },
                        h('div', { style: S.laneHead }, h('span', null, lane.name), h('span', null, laneTasks.length)),
                        laneTasks.length === 0 ? h('div', { style: { fontSize: 11, color: V.idle, textAlign: 'center', padding: '12px 0' } }, '—')
                          : laneTasks.map(card));
                    })));
              }),
          // 历史任务板（折叠）
          done.length > 0 && h('div', { style: S.history },
            h('div', { style: S.histHead, onClick: () => setHistOpen(!histOpen) },
              h('span', null, histOpen ? '▾' : '▸'), `历史任务板（${done.length}）`),
            histOpen && h('div', { style: { padding: '0 12px 12px' } },
              h('input', { style: { ...S.input, width: 220, marginBottom: 8 }, placeholder: '搜索任务名…', value: histQuery, onChange: (e) => setHistQuery(e.target.value) }),
              h('table', { style: S.table },
                h('thead', null, h('tr', null, ['任务', '负责人', '流程', '完成时间', ''].map((x, i) => h('th', { key: `${x}-${i}`, style: S.th }, x)))),
                h('tbody', null, histRows.map((t) => h('tr', { key: t.task },
                  h('td', { style: S.td }, t.task),
                  h('td', { style: S.td }, t.ownerDisplay ?? t.claimer ?? '—'),
                  h('td', { style: S.td }, t.profile),
                  h('td', { style: S.td }, relDay(t.updated)),
                  h('td', { style: S.td }, h('button', {
                    style: { ...S.btn(false), padding: '1px 8px', fontSize: 11 },
                    onClick: () => { setInsightModal(t); loadInsight(t); },
                  }, '运行记录')))))))),
        ),
        // 任务运行记录弹窗（活动/历史共用；优先读归档快照，避免同一会话串多个任务）
        insightModal && h('div', { style: S.overlayBox, onClick: () => setInsightModal(null) },
          h('div', {
            style: {
              ...S.modal,
              width: 980,
              maxWidth: '94vw',
              height: '72vh',
              maxHeight: '86vh',
              boxSizing: 'border-box',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            },
            onClick: (e) => e.stopPropagation(),
          },
            h('div', { style: { ...S.hTitle, marginBottom: 8, flexShrink: 0 } }, `运行记录 · ${insightModal.task}`),
            h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', paddingRight: 4 } },
              h(InsightView, { ins: insight[insightModal.task], onRefresh: () => loadInsight(insightModal), showButton: false })),
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10, flexShrink: 0 } },
              h('button', { style: S.btn(false), onClick: () => loadInsight(insightModal) }, '刷新'),
              h('button', { style: S.btn(false), onClick: () => setInsightModal(null) }, '关闭')))),

        // 资产同步预览
        syncPreview && h(SyncPreviewModal, {
          state: syncPreview,
          busy,
          onToggle: toggleSyncPath,
          onSelectSafe: selectSafeSync,
          onClose: () => setSyncPreview(null),
          onApply: applySync,
        }),

        // 立项模态（需求 / fix 直通 两种模式；任务名、描述、参考材料与开发基线共用）
        modal && h('div', { style: S.overlayBox },
          h('div', {
            style: S.modal,
            onClick: (e) => e.stopPropagation(),
            onDragOver: (e) => { e.preventDefault(); },
            onDrop: (e) => { e.preventDefault(); uploadFiles(e.dataTransfer?.files); },
          },
            h('div', { style: { ...S.hTitle, marginBottom: 10 } }, '新建任务'),
            h('div', { style: { display: 'flex', gap: 6, marginBottom: 14 } },
              [['new', '需求'], ['fix', '快速修复']].map(([m, label]) =>
                h('button', {
                  key: m,
                  style: { ...S.btn(false), padding: '4px 12px', fontSize: 12, borderRadius: 14,
                    background: (modal.mode ?? 'new') === m ? V.brand : 'transparent',
                    color: (modal.mode ?? 'new') === m ? V.brandInvert : V.text },
                  onClick: () => setModal({ ...modal, mode: m }),
                }, label))),
            h('div', { style: { fontSize: 11, color: V.sub, margin: '-8px 0 12px' } },
              (modal.mode ?? 'new') === 'fix'
                ? '简单 bug 修复：跳过文档审批，PM 评估质量门后交你裁决（轻量=只开发+验证）'
                : '完整流程：提案澄清 → 流程判定 → 人工审批 → 开发实施'),
            h('div', { style: S.field }, h('label', { style: S.label }, '任务名（可选，留空自动按描述生成英文短名）'),
              h('input', {
                style: { ...S.input, ...(taskNameErr ? { borderColor: V.err, boxShadow: `0 0 0 1px ${V.err}` } : {}) },
                value: modal.name,
                autoFocus: true,
                placeholder: '留空自动起名；仅限英文/数字/-_',
                'aria-invalid': taskNameErr ? 'true' : 'false',
                onChange: (e) => setModal({ ...modal, name: e.target.value }),
              }),
              h('div', { style: { fontSize: 11, color: taskNameErr ? V.err : V.sub, marginTop: 3, lineHeight: 1.5 } },
                taskNameErr
                  ? `⚠️ ${taskNameErr}`
                  : '仅限英文、数字、- 和 _（不能含中文）；中文需求写在下方描述里，任务名留空即自动起名。'),
              taskNameErr && h('button', {
                style: { ...S.btn(false), padding: '2px 8px', fontSize: 11, marginTop: 4 },
                onClick: () => setModal({ ...modal, name: '' }),
              }, '清空任务名，改用自动起名')),
            h('div', { style: S.field }, h('label', { style: S.label }, '一句话需求描述'),
              h('input', { style: S.input, value: modal.desc, onChange: (e) => setModal({ ...modal, desc: e.target.value }) })),
            h('div', { style: S.field },
              h('label', { style: S.label }, '参考材料（可选，可多选文件 / 图片 / 整个原型目录）'),
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                h('input', {
                  style: { ...S.input, flex: '1 1 190px', minWidth: 0 },
                  value: modal.pathDraft ?? '',
                  placeholder: '工作区相对路径，如 docs/prototype',
                  onChange: (e) => setModal({ ...modal, pathDraft: e.target.value }),
                  onKeyDown: (e) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    const p = (modal.pathDraft ?? '').trim();
                    if (p) { addRefs([{ path: p }]); setModal({ ...modal, pathDraft: '' }); }
                  },
                }),
                h('button', {
                  style: S.btn(false),
                  disabled: !(modal.pathDraft ?? '').trim(),
                  onClick: () => {
                    const p = (modal.pathDraft ?? '').trim();
                    if (!p) return;
                    addRefs([{ path: p }]);
                    setModal({ ...modal, pathDraft: '' });
                  },
                }, '添加'),
                h('button', {
                  style: S.btn(false),
                  onClick: () => {
                    if (browse) {
                      // 收起不丢勾选：还有勾选未加入时先提示，避免用户以为已经加过了。
                      if ((browse.selected ?? []).length > 0) {
                        toast(`还有 ${browse.selected.length} 项已勾选但未加入参考材料：请先点「添加所选」`, false);
                        return;
                      }
                      setBrowse(null);
                      return;
                    }
                    const cur = (modal.pathDraft ?? '').trim();
                    browseInto(cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) : '');
                  },
                }, browse ? '收起' : '浏览…'),
                h('button', {
                  style: S.btn(!!uploading),
                  disabled: !!uploading,
                  onClick: () => filePickRef.current?.click(),
                }, uploading ? `上传中 ${uploading.done}/${uploading.total}` : '上传文件…'),
                h('input', {
                  ref: filePickRef,
                  type: 'file',
                  multiple: true,
                  style: { display: 'none' },
                  onChange: (e) => {
                    uploadFiles(e.target.files);
                    e.target.value = '';
                  },
                })),
              h('div', { style: { fontSize: 11, color: V.sub, marginTop: 2 } },
                `工作区文件/目录会按原样拷入任务 inputs/；本机文件可多选或拖入，同样归档。最多 ${MATERIAL_MAX_FILES} 项、合计 ${humanSize(MATERIAL_MAX_BYTES)}。`),
              (modal.refs ?? []).length > 0
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 } },
                  h('div', { style: { fontSize: 11, color: V.ok } }, `✅ 已加入 ${(modal.refs ?? []).length} 项参考材料（立项时随任务归档）：`),
                  (modal.refs ?? []).map((r) => h('div', {
                    key: r.path,
                    title: r.path,
                    style: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 6px', border: `1px solid ${V.border2}`, borderRadius: 6, background: V.fieldBg, fontSize: 11 },
                  },
                    h('span', null, refIcon(r)),
                    h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, r.name || refName(r.path)),
                    r.kind === 'dir' && h('span', { style: { color: V.sub, flexShrink: 0 } }, '目录'),
                    r.kind === 'upload' && h('span', { style: { color: V.sub, flexShrink: 0 } }, humanSize(r.size) || '本机'),
                    h('button', {
                      style: { ...S.btn(false), padding: '0 6px', fontSize: 11, lineHeight: '18px', flexShrink: 0 },
                      title: '移除',
                      onClick: () => removeRef(r.path),
                    }, '×'))))
                : h('div', { style: { fontSize: 11, color: V.sub, marginTop: 6, padding: '4px 8px', border: `1px dashed ${V.border2}`, borderRadius: 6 } },
                  '尚未加入参考材料。点「浏览…」在工作区里勾选后，还要点「添加所选」才会加入；本机文件用「上传文件…」或直接拖进来。'),
              // 工作区内浏览：可跨目录多选；目录可整目录引用（原型文件夹）
              browse && h('div', { style: { marginTop: 6, border: `1px solid ${V.border2}`, borderRadius: 6, padding: '6px 8px', fontSize: 12, maxHeight: 220, overflowY: 'auto', background: V.fieldBg } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4, color: V.sub, flexWrap: 'wrap' } },
                  h('span', { style: { flex: 1, minWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    browse.dir ? `工作区根目录/${browse.dir}` : '工作区根目录'),
                  browse.dir ? h('button', {
                    style: { ...S.btn(false), padding: '1px 8px', fontSize: 11 },
                    onClick: () => browseInto(browse.parent ?? ''),
                  }, '‹ 上级') : null,
                  browse.dir ? h('button', {
                    style: { ...S.btn(false), padding: '1px 8px', fontSize: 11 },
                    onClick: () => addRefs([{ path: browse.dir, kind: 'dir' }]),
                  }, '引用当前目录') : null,
                  h('button', {
                    style: (browse.selected ?? []).length > 0
                      ? { ...S.btn(false, true), padding: '4px 14px', fontSize: 12, fontWeight: 600, boxShadow: `0 0 0 2px color-mix(in srgb, ${V.brand} 30%, transparent)` }
                      : { ...S.btn(true), padding: '1px 8px', fontSize: 11 },
                    disabled: !(browse.selected ?? []).length,
                    title: (browse.selected ?? []).length > 0 ? '把勾选的文件加入参考材料' : '先勾选文件；勾选后这里会变亮',
                    onClick: () => {
                      const picked = browse.selected ?? [];
                      if (picked.length === 0) return;
                      addRefs(picked);
                      setBrowse((b) => ({ ...b, selected: [] }));
                      toast(`已加入 ${picked.length} 项参考材料（立项时会随任务归档）`, true);
                    },
                  }, `添加所选（${(browse.selected ?? []).length}）`)),
                h('div', {
                  style: {
                    fontSize: 11, marginBottom: 4, lineHeight: 1.5,
                    color: (browse.selected ?? []).length > 0 ? V.brand : V.sub,
                    fontWeight: (browse.selected ?? []).length > 0 ? 600 : 400,
                  },
                }, (browse.selected ?? []).length > 0
                  ? `已勾选 ${(browse.selected ?? []).length} 项，还没加入 —— 点上方蓝底「添加所选（${(browse.selected ?? []).length}）」才会生效。`
                  : '勾选文件名（可多选，目录点进去继续勾）；勾选后要点「添加所选」才会加入参考材料。'),
                browse.loading && h('div', { style: { color: V.sub, padding: '4px 2px' } }, '加载中…'),
                browse.error && h('div', { style: { color: V.err, padding: '4px 2px' } }, browse.error),
                !browse.loading && !browse.error && (browse.entries?.length
                  ? browse.entries.map((e) => {
                      const p = browse.dir ? `${browse.dir}/${e.name}` : e.name;
                      const selected = (browse.selected ?? []).some((s) => s.path === p);
                      return h('div', {
                        key: e.kind + '/' + e.name,
                        className: 'hk-browse-row',
                        style: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 6px', borderRadius: 4, cursor: 'pointer', color: e.kind === 'dir' ? V.brand : V.text },
                        onClick: () => {
                          if (e.kind === 'dir') { browseInto(p); return; }
                          setBrowse((b) => {
                            const list = b?.selected ?? [];
                            return { ...b, selected: selected ? list.filter((s) => s.path !== p) : [...list, { path: p, kind: 'file' }] };
                          });
                        },
                      },
                        h('span', { style: { width: 14, flexShrink: 0, color: selected ? V.brand : V.sub } }, e.kind === 'dir' ? '📁' : (selected ? '☑' : '☐')),
                        h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, e.name),
                        e.kind === 'dir' && h('button', {
                          style: { ...S.btn(false), padding: '0 6px', fontSize: 11, flexShrink: 0 },
                          title: '引用整个目录',
                          onClick: (ev) => { ev.stopPropagation(); addRefs([{ path: p, kind: 'dir' }]); },
                        }, '＋'));
                    })
                  : h('div', { style: { color: V.sub, padding: '4px 2px' } }, '（空目录）')))),
            // 开发基线（可选）：各仓分支选择 → /hk-new --base；分支清单按需加载，不阻塞面板
            Object.keys(branches[ws.id] ?? ws?.gitBranches ?? {}).length > 0 && h('div', { style: S.field },
              h('label', { style: S.label }, '开发基线（可选，留空 = 仓库默认基线）'),
              Object.entries(branches[ws.id] ?? ws.gitBranches ?? {}).map(([repo, repoBranches]) => h('div', { key: repo, style: { display: 'flex', gap: 6, alignItems: 'center', marginBottom: 4 } },
                h('span', { style: { minWidth: 90, fontSize: 12, color: V.sub } }, repo),
                h(Combobox, {
                  style: { flex: 1 },
                  value: (modal.base ?? {})[repo] ?? '',
                  placeholder: '默认（仓库基线）',
                  options: repoBranches ?? [],
                  onChange: (v) => setModal({ ...modal, base: { ...(modal.base ?? {}), [repo]: v } }),
                }))),
              h('div', { style: { fontSize: 11, color: V.sub, marginTop: 2 } },
                '内核会从所选基线新建 feat/harness-<任务> 开发分支；归档默认合回该基线，同时作为 BA/SA/RR 的分析基点。')),
            h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center', flexWrap: 'wrap' } },
              createBlockedReason && h('div', { style: { fontSize: 11, color: V.warn, marginRight: 'auto', maxWidth: 250, lineHeight: 1.5 } },
                `⛔ 暂不能立项：${createBlockedReason}`),
              h('button', { style: S.btn(false), onClick: closeTaskModal }, '取消'),
              h('button', {
                style: S.btn(!!createBlockedReason, true),
                disabled: !!createBlockedReason,
                title: createBlockedReason || '创建立项并进入专属会话',
                onClick: () => {
                  if (createBlockedReason) return;
                  const mode = modal.mode ?? 'new';
                  const name = modal.name.trim() || '--auto';
                  const refs = modal.refs ?? [];
                  // 兜底：浏览里勾了却忘了点「添加所选」的，也一并带上，避免静默丢参考材料。
                  const stragglers = (browse?.selected ?? []).filter((s) => !refs.some((r) => r.path === s.path));
                  const files = [...refs, ...stragglers].map((r) => ` --file ${quoteArg(r.path)}`).join('');
                  const basePairs = Object.entries(modal.base ?? {}).filter(([, b]) => (b ?? '').trim()).map(([r, b]) => `${r}:${b.trim()}`);
                  const base = basePairs.length > 0 ? ` --base ${basePairs.join(',')}` : '';
                  if (stragglers.length > 0) toast(`已顺带加入 ${stragglers.length} 项已勾选但未点「添加所选」的参考材料`, true);
                  runFresh(mode === 'fix' ? `/hk-fix ${name} ${modal.desc.trim()}${files}${base}` : `/hk-new ${name} ${modal.desc.trim()}${files}${base}`);
                  uploadBatch.current = null;
                  setModal(null);
                  setBrowse(null);
                  setUploading(null);
                },
              }, '立项')))),
        // 认领迁移弹窗（②）：遗留 board.md 里疑似本人的进行中任务 → 迁入 tasks/<slug>/board.md。
        claimModal && h('div', { style: S.overlayBox },
          h('div', { style: S.modal, onClick: (e) => e.stopPropagation() },
            h('div', { style: { ...S.hTitle, marginBottom: 8 } }, '认领进行中任务'),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 10, lineHeight: 1.6 } },
              `检测到 ${claimModal.tasks.length} 个仍在旧版统一看板、且本机有操作记录的任务。认领后它们会迁入你的分片（tasks/${config?.member?.slug}/board.md），后续看板更新只写你的分片；已完成历史任务保持不动。`),
            h('div', { style: { maxHeight: 260, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 } },
              claimModal.tasks.map((t) => h('label', { key: t.task, style: { display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12, cursor: 'pointer', padding: '6px 8px', border: `1px solid ${V.border2}`, borderRadius: 6, background: V.fieldBg } },
                h('input', {
                  type: 'checkbox',
                  checked: claimModal.selected.has(t.task),
                  onChange: (e) => {
                    const next = new Set(claimModal.selected);
                    if (e.target.checked) next.add(t.task); else next.delete(t.task);
                    setClaimModal({ ...claimModal, selected: next });
                  },
                }),
                h('span', { style: { flex: 1 } },
                  h('div', null, h('b', null, t.task), ` · ${t.status}`),
                  h('div', { style: { color: V.sub, fontSize: 11, marginTop: 2 } }, `${t.updated || '—'}${t.hint && t.hint !== '—' ? ` · ${t.hint}` : ''}`))))),
            h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
              h('button', { style: S.btn(false), onClick: () => dismissClaimModal(true) }, '暂不认领'),
              h('button', {
                style: S.btn(busy || claimModal.selected.size === 0, true),
                disabled: busy || claimModal.selected.size === 0,
                onClick: () => {
                  setBusy(true);
                  fetch('/harness-kit/claim-board', {
                    method: 'POST', headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ workspace: ws.id, tasks: [...claimModal.selected] }),
                  }).then((r) => r.json()).then((j) => {
                    toast(j.ok ? `已认领 ${j.moved?.length ?? 0} 个任务到你的看板` : (j.error || '认领失败'), j.ok);
                    if (j.ok) { dismissClaimModal(true); fetchState(); }
                  }).catch((e) => toast(e.message, false)).finally(() => setBusy(false));
                },
              }, `认领 ${claimModal.selected.size} 个任务`)))),
        // 新版本弹窗：每个版本只弹一次（左上角横幅仍保留，直到「知道了」）。
        updateModal && updateInfo?.updateAvailable && h('div', { style: S.overlayBox },
          h('div', { style: { ...S.modal, width: 420, textAlign: 'center' }, onClick: (e) => e.stopPropagation() },
            h('div', { style: { fontSize: 32, marginBottom: 8 } }, '⬆️'),
            h('div', { style: { ...S.hTitle, marginBottom: 6 } }, 'Harness Kit 有新版本'),
            h('div', { style: { fontSize: 13, marginBottom: 4 } },
              `${updateInfo.latest} 可用（当前 ${updateInfo.current}）`),
            // 本版看点：host 从 registry manifest 的 highlights 字段取 1~3 条；取不到就整块不显示。
            Array.isArray(updateInfo.highlights) && updateInfo.highlights.length > 0 && h('div', {
              style: { textAlign: 'left', margin: '10px 0 12px', padding: '10px 12px', borderRadius: 8, background: V.bg },
            },
              h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 6 } }, '本版看点'),
              h('ul', { style: { margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.8 } },
                updateInfo.highlights.map((x, i) => h('li', { key: i }, x)))),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 14, lineHeight: 1.6 } },
              '到 Plugins → Harness Kit → Update 一键更新；更新后重启 DSH 生效。'),
            h('div', { style: { display: 'flex', gap: 8, justifyContent: 'center' } },
              h('a', {
                href: 'https://github.com/LaoLiang-agent/HarnessKit/releases',
                target: '_blank', rel: 'noreferrer',
                style: { ...S.btn(false), textDecoration: 'none', display: 'inline-flex', alignItems: 'center' },
              }, '查看更新说明'),
              h('button', { style: S.btn(false, true), onClick: () => setUpdateModal(false) }, '知道了')))),
        // Toast
        h('div', { style: S.toastWrap },
          toasts.map((tst) => h('div', {
            key: tst.id, style: S.toast(tst.ok),
            onClick: () => !tst.ok && setToasts((ts) => ts.filter((x) => x.id !== tst.id)),
          }, tst.text))),
      );
    }

    // ---------- 配置视图组件 ----------
    function ConfigView({ config, syncMeta, ws, busy, saveConfig, runInit, onOrchestrate, catalog, toast, updateInfo, updateChecking, onCheckUpdate, onShowUpdate, onRefresh }) {
      const k = config.kit;
      const initGap = (ws?.attention ?? []).find((a) => a.kind === 'init-incomplete') ?? null;
      const modelEntry = (provider, model) => (catalog ?? [])
        .find((c) => c.provider === (provider || ''))?.models?.find((mo) => mo.id === model);
      const providerModelsOf = (provider) => (catalog ?? [])
        .find((c) => c.provider === (provider || ''))?.models ?? [];
      const modelLabelOf = (mo) => {
        const name = typeof mo?.name === 'string' ? mo.name.trim() : '';
        return name || (typeof mo?.id === 'string' ? mo.id : '');
      };
      // 界面显示模型名，但状态和落盘仍保存模型 id。重名时仅在选项尾部补 id 消歧。
      const modelOptionLabelOf = (provider, mo) => {
        const label = modelLabelOf(mo);
        const models = providerModelsOf(provider);
        return models.filter((x) => modelLabelOf(x) === label).length > 1 ? `${label} (${mo.id})` : label;
      };
      const modelDisplayOf = (provider, model) => {
        const entry = modelEntry(provider, model);
        return entry ? modelOptionLabelOf(provider, entry) : (model || '');
      };
      const resolveModelInput = (provider, text) => {
        const raw = String(text ?? '');
        const value = raw.trim();
        if (!value) return raw;
        const models = providerModelsOf(provider);
        const hit = models.find((mo) => modelOptionLabelOf(provider, mo) === value)
          ?? models.find((mo) => modelLabelOf(mo) === value)
          ?? models.find((mo) => mo.id === value);
        return hit ? hit.id : raw;
      };
      const reasoningEfforts = (provider, model) => modelEntry(provider, model)?.reasoning?.efforts ?? [];
      // 默认 low：模型声明支持 low 时用它；不支持时回退该模型自己的默认（不硬塞一个
      // 它不认识的等级，DSH 会在派发前拒绝 unsupported explicit effort）。
      const defaultEffort = (provider, model) => {
        const efforts = reasoningEfforts(provider, model);
        if (efforts.some((e) => e.id === 'low')) return 'low';
        return modelEntry(provider, model)?.reasoning?.defaultEffort ?? '';
      };
      const providerMissing = (m) => !!m.provider && (catalog ?? []).length > 0 && !(catalog ?? []).some((c) => c.provider === m.provider);
      const toModelRow = (name, m) => ({
        name,
        provider: m.provider ?? '',
        model: m.model ?? '',
        reasoning_effort: m.reasoning_effort ?? defaultEffort(m.provider ?? '', m.model ?? ''),
      });
      const [branches, setBranches] = useState(() => Object.fromEntries((k.sources ?? []).map((s) => [s.name, s.branch ?? ''])));
      const [autoSync, setAutoSync] = useState(k.assets?.autoSync === true);
      // 集成模式：kit.worktree.integration（push 默认）；老配置 autoClose:false 视为 off。
      // local（只在本机合并不推送）已移除，老配置按 push 显示并提示一次。
      const [integration, setIntegration] = useState(
        k.worktree?.integration === 'off' || k.worktree?.autoClose === false ? 'off' : 'push');
      const [local, setLocal] = useState(null);
      const [localSel, setLocalSel] = useState({});
      const [localBusy, setLocalBusy] = useState(false);
      const [teamModels, setTeamModels] = useState(() => Object.entries(k.models ?? {}).map(([name, m]) => toModelRow(name, m)));
      const [localModels, setLocalModels] = useState(() => Object.entries(k.localModels ?? {}).map(([name, m]) => toModelRow(name, m)));
      const [modelScope, setModelScope] = useState('local');
      const editingModels = modelScope === 'local' ? localModels : teamModels;
      const setEditingModels = (next) => (modelScope === 'local' ? setLocalModels(next) : setTeamModels(next));
      const localOverrideNames = new Set(localModels.map((m) => m.name).filter(Boolean));
      const teamDefaultNames = new Set(teamModels.map((m) => m.name).filter(Boolean));
      const copyTeamDefaults = () => {
        const merged = new Map(teamModels.map((m) => [m.name, m]));
        for (const m of localModels) if (m.name) merged.set(m.name, m);
        setLocalModels([...merged.values()]);
      };
      const [applyMode, setApplyMode] = useState(k.applyMode ?? 'auto');
      // 上下文压缩：工作区级本机设置（.harness/local/context.json）
      const [autoCompact, setAutoCompact] = useState(config?.context?.autoCompact !== false);
      const [compactBudget, setCompactBudget] = useState(String(config?.context?.budget ?? '20%'));
      const [turnStartCompact, setTurnStartCompact] = useState(config?.context?.turnStartCompact === true);
      useEffect(() => {
        setBranches(Object.fromEntries((k.sources ?? []).map((s) => [s.name, s.branch ?? ''])));
        setAutoSync(k.assets?.autoSync === true);
        setIntegration(k.worktree?.integration === 'off' || k.worktree?.autoClose === false ? 'off' : 'push');
        setTeamModels(Object.entries(k.models ?? {}).map(([name, m]) => toModelRow(name, m)));
        setLocalModels(Object.entries(k.localModels ?? {}).map(([name, m]) => toModelRow(name, m)));
        setApplyMode(k.applyMode ?? 'auto');
        setAutoCompact(config?.context?.autoCompact !== false);
        setCompactBudget(String(config?.context?.budget ?? '20%'));
        setTurnStartCompact(config?.context?.turnStartCompact === true);
        setLocalSel({});
      }, [ws.id]);
      const loadLocal = useCallback(() => {
        fetch(`/harness-kit/local?workspace=${encodeURIComponent(ws.id)}`, { cache: 'no-store' })
          .then((r) => r.json())
          .then((j) => {
            if (!j.ok) { setLocal({ sources: [] }); return; }
            setLocal(j);
            setLocalSel((prev) => {
              const next = { ...prev };
              for (const s of j.sources ?? []) {
                const pending = (s.candidates ?? []).filter((c) => c.pending);
                const valid = new Set(pending.map((c) => c.path));
                if (!Array.isArray(next[s.name])) {
                  // 默认勾选高置信项；普通配置项由用户自行勾选
                  next[s.name] = pending.filter((c) => c.reason === 'high').map((c) => c.path);
                } else {
                  next[s.name] = next[s.name].filter((p) => valid.has(p));
                }
              }
              return next;
            });
          })
          .catch(() => setLocal({ sources: [] }));
      }, [ws.id]);
      useEffect(() => { loadLocal(); }, [loadLocal]);
      const toggleLocal = (repo, path, checked) => {
        setLocalSel((prev) => {
          const cur = new Set(prev[repo] ?? []);
          if (checked) cur.add(path); else cur.delete(path);
          return { ...prev, [repo]: [...cur] };
        });
      };
      const localAction = (repo, action, paths) => {
        setLocalBusy(true);
        // 同时带 query 与 body：兼容尚未重载、仍从 query 解析 workspace 的旧 Host。
        fetch(`/harness-kit/local?workspace=${encodeURIComponent(ws.id)}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspace: ws.id, repo, action, paths }),
        }).then((r) => r.json()).then((j) => {
          const notes = j.notes ?? [];
          const detail = notes.length > 3 ? `${notes.slice(0, 3).join('；')} 等 ${notes.length} 项` : notes.join('；');
          toast(j.ok ? (detail || (action === 'approve' ? '已同步' : '已跳过')) : j.error || '操作失败', j.ok);
          if (j.ok) loadLocal();
        }).catch((e) => toast(e.message, false)).finally(() => setLocalBusy(false));
      };
      // IM 通知配置（本机 .harness/local/im-config.json，不提交）
      const [imConfig, setImConfig] = useState(null);
      const [imAudit, setImAudit] = useState([]);
      const [showAudit, setShowAudit] = useState(false);
      const [imBusy, setImBusy] = useState(false);
      const [feishuGuideOpen, setFeishuGuideOpen] = useState(false);
      const [feishuTested, setFeishuTested] = useState(false);
      // 统一读取 JSON：Host 路由未加载/返回空响应时给出可操作提示，而不是 JSON 解析异常
      const readJsonResponse = async (res) => {
        const text = await res.text().catch(() => '');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON，下面统一报错 */ }
        if (!res.ok) {
          const detail = data?.error || text.trim().slice(0, 160) || '空响应';
          const hint = (res.status === 404 || res.status === 405)
            ? '（Host 未加载新路由，请完全退出并重启 DSH，而不是只刷新页面）'
            : '';
          throw new Error(`HTTP ${res.status}：${detail}${hint}`);
        }
        if (!data) throw new Error(`服务返回空响应（HTTP ${res.status}），请重启 DSH 后重试`);
        return data;
      };
      const loadImConfig = useCallback(() => {
        fetch(`/harness-kit/im-config?workspace=${encodeURIComponent(ws.id)}`, { cache: 'no-store' })
          .then((r) => r.json())
          .then((j) => {
            setImConfig(j.ok ? j.config : null);
            setFeishuTested(Boolean(j.ok && j.config?.channels?.feishu?.enabled));
          })
          .catch(() => setImConfig(null));
      }, [ws.id]);
      const loadImAudit = useCallback(() => {
        fetch(`/harness-kit/im-audit?workspace=${encodeURIComponent(ws.id)}`, { cache: 'no-store' })
          .then((r) => r.json())
          .then((j) => { if (j.ok) setImAudit(j.entries ?? []); })
          .catch(() => {});
      }, [ws.id]);
      useEffect(() => { loadImConfig(); }, [loadImConfig]);
      const setImChannel = (channel, patch) => {
        const credentialChange = channel === 'feishu' && patch
          && ('appId' in patch || 'appSecret' in patch || 'targetOpenId' in patch);
        if (credentialChange) setFeishuTested(false);
        // 改了凭据/目标后先停用，必须重新测试并手动启用，避免旧配置看似生效
        const nextPatch = credentialChange ? { ...patch, enabled: false } : patch;
        setImConfig((prev) => (prev ? {
          ...prev,
          channels: { ...prev.channels, [channel]: { ...(prev.channels?.[channel] ?? {}), ...nextPatch } },
        } : prev));
      };
      // 统一保存入口：返回 Promise<boolean>，便于启用开关在失败时回滚 UI。
      const persistImConfig = (config, okMessage = 'IM 配置已保存') => {
        setImBusy(true);
        return fetch('/harness-kit/im-config', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspace: ws.id, config }),
        }).then(readJsonResponse).then((j) => {
          toast(j.ok ? okMessage : (j.error || '保存失败'), j.ok);
          return j.ok === true;
        }).catch((e) => {
          toast(e.message, false);
          return false;
        }).finally(() => setImBusy(false));
      };
      const saveImConfig = () => {
        if (!imConfig) return;
        const f = imConfig.channels?.feishu ?? {};
        if (f.enabled && (!f.appId || !f.appSecret || !f.targetOpenId)) {
          toast('飞书配置不完整：请填写 App ID、App Secret，并获取 Open ID 后再启用', false);
          return;
        }
        if (f.enabled && !feishuTested) {
          toast('请先点「发送测试消息」，确认飞书能收到测试卡片后再启用', false);
          return;
        }
        persistImConfig(imConfig);
      };
      // 启用开关单独持久化：用户勾选后经常忘记再点保存，导致“看起来启用了但实际没保存”。
      const toggleFeishuEnabled = (checked) => {
        if (!imConfig) return;
        const f = imConfig.channels?.feishu ?? {};
        if (checked) {
          if (!f.appId || !f.appSecret || !f.targetOpenId) {
            toast('请先填写 App ID、App Secret，并获取 Open ID，再勾选启用', false);
            return;
          }
          if (!feishuTested) {
            toast('请先点「发送测试消息」，确认飞书能收到测试卡片后再勾选启用', false);
            return;
          }
        }
        const previous = imConfig;
        const next = {
          ...imConfig,
          channels: { ...imConfig.channels, feishu: { ...f, enabled: checked } },
        };
        setImConfig(next);
        persistImConfig(next, checked ? '飞书审批通知已启用并保存' : '飞书审批通知已停用并保存').then((ok) => {
          if (!ok) setImConfig(previous);
        });
      };
      const fetchFeishuOpenId = () => {
        const f = imConfig?.channels?.feishu ?? {};
        if (!f.appId || !f.appSecret) {
          toast('请先填写 App ID 和 App Secret', false);
          return;
        }
        setImBusy(true);
        fetch('/harness-kit/im-feishu-openid', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ appId: f.appId, appSecret: f.appSecret }),
        }).then(readJsonResponse).then((j) => {
          if (!j.ok) throw new Error(j.error || '获取 Open ID 失败');
          setImChannel('feishu', { targetOpenId: j.openId });
          const extra = (j.users?.length ?? 0) > 1 ? '（应用可见多个用户，已填第一个；建议把应用可用范围只设为自己）' : '';
          toast(`已获取 ${j.name ? `${j.name} 的` : ''}Open ID${extra}`, true);
        }).catch((e) => toast(e.message, false)).finally(() => setImBusy(false));
      };

      const testImChannel = (channel) => {
        if (!imConfig) return;
        setImBusy(true);
        // 先保存再测试，避免测到旧配置
        fetch('/harness-kit/im-config', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workspace: ws.id, config: imConfig }),
        }).then(readJsonResponse).then((saved) => {
          if (!saved.ok) throw new Error(saved.error || '保存失败');
          return fetch('/harness-kit/im-test', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspace: ws.id, channel }),
          });
        }).then(readJsonResponse).then((j) => {
          if (j.ok) setFeishuTested(true);
          const enabled = imConfig?.channels?.feishu?.enabled === true;
          toast(j.ok
            ? `测试消息已发送（${j.messageId ?? 'ok'}）${enabled ? '' : '；请勾选「启用飞书审批通知」（勾选即保存）'}`
            : (j.error || '发送失败'), j.ok);
        }).catch((e) => toast(e.message, false)).finally(() => setImBusy(false));
      };

      // 成员名（本机 .harness/local/member.json + 资产仓库 OWNER）：新建任务门禁。
      const member = config.member ?? null;
      const [memberDisplay, setMemberDisplay] = useState(member?.display ?? '');
      const [memberSlug, setMemberSlug] = useState(member?.slug ?? '');
      const [avatarBusy, setAvatarBusy] = useState(false);
      const [avatarVer, setAvatarVer] = useState(0);
      const avatarPickRef = useRef(null);
      const memberNeedsSlug = memberDisplay.trim() && !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(memberDisplay.trim());
      useEffect(() => {
        setMemberDisplay(member?.display ?? '');
        setMemberSlug(member?.slug ?? '');
      }, [ws.id, member?.slug, member?.display]);
      const memberSlugOk = /^[a-z0-9][a-z0-9-]{0,31}$/.test((memberNeedsSlug ? memberSlug : memberDisplay).trim());
      const saveMember = () => {
        const display = memberDisplay.trim();
        const slug = (memberNeedsSlug ? memberSlug : display).trim();
        if (!display) { toast('成员名不能为空', false); return; }
        if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug)) {
          toast('仓库目录名只允许小写英文/数字/连字符，字母或数字开头，≤32 字符；不能输入中文', false);
          return;
        }
        saveConfig({ member: { display, slug } }, '成员名已保存');
      };

      const kv = (label, value) => h('div', { style: S.kv }, h('span', { style: { color: V.sub, minWidth: 96 } }, label), h('span', null, value ?? '—'));

      // 设置页分类 Tab
      const [tab, setTab] = useState('basic');
      const tabs = [
        { id: 'basic', label: '基础' },
        { id: 'model', label: '模型' },
        { id: 'im', label: 'IM 通知' },
        { id: 'advanced', label: '高级' },
      ];

      return h('div', null,
        // Tab 导航
        h('div', { style: { display: 'flex', gap: 4, marginBottom: 16, borderBottom: `1px solid ${V.border}`, paddingBottom: 8 } },
          tabs.map((t) => h('button', {
            key: t.id,
            style: {
              ...S.btn(false),
              padding: '6px 16px',
              fontSize: 13,
              borderRadius: '6px 6px 0 0',
              borderBottom: tab === t.id ? `2px solid ${V.brand}` : '2px solid transparent',
              color: tab === t.id ? V.brand : V.sub,
              background: tab === t.id ? V.surface : 'transparent',
            },
            onClick: () => { setTab(t.id); if (t.id === 'im') loadImAudit(); },
          }, t.label))),

        // 基础 Tab
        tab === 'basic' && h('div', null,
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, '成员'),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8, lineHeight: 1.6 } },
              '成员名用于看板分片与任务归属：必须设置后才能新建任务。展示名可以是中文；仓库目录名（slug）只允许小写英文/数字/连字符。'),
            member && h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 } },
              h('span', { style: { minWidth: 96, fontSize: 12, color: V.sub } }, '头像（可选）'),
              member.avatar
                ? h('img', {
                    src: `/harness-kit/member-avatar?workspace=${encodeURIComponent(ws.id)}&slug=${encodeURIComponent(member.slug)}&v=${avatarVer}`,
                    style: { width: 32, height: 32, borderRadius: '50%', objectFit: 'cover', border: `1px solid ${V.border2}` },
                  })
                : h('span', { style: { ...S.avatar, width: 32, height: 32, fontSize: 14 } }, (member.display || '?').slice(0, 1).toUpperCase()),
              h('button', { style: S.btn(avatarBusy), disabled: avatarBusy, onClick: () => avatarPickRef.current?.click() }, avatarBusy ? '上传中…' : (member.avatar ? '更换头像' : '上传头像')),
              member.avatar && h('button', {
                style: S.btn(avatarBusy), disabled: avatarBusy,
                onClick: () => {
                  setAvatarBusy(true);
                  fetch(`/harness-kit/member-avatar?workspace=${encodeURIComponent(ws.id)}`, { method: 'DELETE' })
                    .then(readJsonResponse).then((j) => {
                      toast(j.ok ? '头像已删除' : (j.error || '删除失败'), j.ok);
                      if (j.ok) { setAvatarVer(Date.now()); onRefresh?.(); }
                    }).catch((e) => toast(e.message, false)).finally(() => setAvatarBusy(false));
                },
              }, '删除'),
              h('input', {
                ref: avatarPickRef, type: 'file', accept: '.jpg,.jpeg,.png,image/jpeg,image/png', style: { display: 'none' },
                onChange: (e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (!f) return;
                  if (!/\.(jpe?g|png)$/i.test(f.name)) { toast('头像只支持 JPG / JPEG / PNG 格式', false); return; }
                  if (f.size > 2 * 1024 * 1024) { toast('头像超过 2 MB 上限', false); return; }
                  setAvatarBusy(true);
                  fetch(`/harness-kit/member-avatar?workspace=${encodeURIComponent(ws.id)}`, {
                    method: 'POST', headers: { 'content-type': f.type || 'application/octet-stream' }, body: f,
                  }).then(readJsonResponse).then((j) => {
                    toast(j.ok ? '头像已保存' : (j.error || '上传失败'), j.ok);
                    if (j.ok) { setAvatarVer(Date.now()); onRefresh?.(); }
                  }).catch((err) => toast(err.message, false)).finally(() => setAvatarBusy(false));
                },
              }),
              h('span', { style: { fontSize: 11, color: V.sub } }, 'JPG / JPEG / PNG，≤2MB；不上传则显示名首字母')),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8, flexWrap: 'wrap' } },
              h('span', { style: { minWidth: 96, fontSize: 12, color: V.sub } }, '成员名'),
              h('input', { style: { ...S.input, width: 180 }, value: memberDisplay, placeholder: '例如：梁亮 或 leo', onChange: (e) => setMemberDisplay(e.target.value) }),
              memberNeedsSlug && h('span', { style: { minWidth: 120, fontSize: 12, color: V.sub } }, '仓库目录名'),
              memberNeedsSlug && h('input', {
                style: { ...S.input, width: 160, ...(memberSlugOk ? {} : { borderColor: V.err }), ...(member ? { opacity: 0.65, cursor: 'not-allowed' } : {}) },
                value: memberSlug,
                placeholder: '例如：liangliang',
                disabled: !!member,
                title: member ? '仓库目录名保存后不可修改' : '只允许小写英文/数字/连字符',
                onChange: (e) => { if (!member) setMemberSlug(e.target.value.replace(/[^a-z0-9-]/gi, '').toLowerCase().slice(0, 32)); },
              }),
              memberNeedsSlug && !member && !memberSlugOk && h('span', { style: { fontSize: 11, color: V.err } }, '仅小写英文/数字/-'),
              h('button', { style: S.btn(busy, true), disabled: busy || !memberDisplay.trim() || !memberSlugOk, onClick: saveMember }, '保存')),
            member && h('div', { style: { fontSize: 12, color: V.sub } },
              `当前：${member.display}（tasks/${member.slug}/board.md）${member.display !== member.slug ? '；展示名可随时改，slug 不可改' : ''}`),
            !member && h('div', { style: { fontSize: 12, color: V.warn } },
              '未设置：新建任务会被拦截，设置后自动归属到本人泳道。')),
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, '资产仓库'),
            kv('地址', k.assets?.url),
            kv('分支', k.assets?.branch),
            kv('模式', ws?.sync?.layout === 'embedded' ? `${k.assets?.mode ?? 'local'}（随工作区仓管理）` : k.assets?.mode),
            kv('同步健康', syncMeta.label),
            kv('上次检查', config.sync?.checkedAt ? new Date(config.sync.checkedAt).toLocaleString() : '—'),
            kv('内容包', k.pack),
            kv('宿主', (k.hosts ?? []).join('、'))),
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, '插件版本'),
            kv('当前版本', updateInfo?.current),
            kv('最新版本', updateChecking ? '检查中…' : (updateInfo?.disabled ? '已关闭' : (updateInfo?.latest ?? (updateInfo && !updateInfo.ok ? '检查失败' : '检查中…')))),
            updateInfo?.updateAvailable && h('div', { style: { fontSize: 12, color: V.brand, marginBottom: 8 } },
              `新版本 ${updateInfo.latest} 可用。请到 Plugins → Harness Kit → Update 更新。`),
            updateInfo && !updateInfo.ok && !updateInfo.disabled && h('div', { style: { fontSize: 11, color: V.sub, marginBottom: 8 } },
              '更新检查失败不会影响插件使用，可能是网络或 registry 不可达。'),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h('button', { style: S.btn(updateChecking), disabled: updateChecking, onClick: () => onCheckUpdate({ notify: true }) }, updateChecking ? '检查中…' : '检查更新'),
              updateInfo?.updateAvailable && h('button', { style: S.btn(false), onClick: onShowUpdate }, '查看更新提示'))),
          (k.sources ?? []).length > 0 && h('div', { style: S.section },
            h('div', { style: S.secTitle }, '子工程基线分支'),
            k.sources.map((s) => h('div', { key: s.name, style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 } },
              h('span', { style: { minWidth: 120, fontSize: 12 } }, `${s.name}（${s.role}）`),
              h('input', { style: { ...S.input, width: 140 }, value: branches[s.name] ?? '', onChange: (e) => setBranches({ ...branches, [s.name]: e.target.value }) }))),
            h('button', {
              style: S.btn(busy, true), disabled: busy,
              onClick: () => saveConfig({ sources: k.sources.map((s) => ({ name: s.name, branch: branches[s.name] ?? s.branch })) }, '基线分支已保存'),
            }, '保存分支')),
          // 流程模式（原 .harness/config.json 的 apply-mode，已并入 kit.json）
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, '流程设置'),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
              'applyMode 决定 CR 通过后是否进入人工审查点（review = CR PASS 后暂停等人工审查，auto = 直接进 TE）。'),
            k.legacyConfig && h('div', { style: { ...S.attn('warn'), marginBottom: 8 } },
              h('span', null, '🟠'),
              h('span', { style: { flex: 1 } },
                `检测到旧 .harness/config.json（apply-mode=${k.legacyConfig.applyMode ?? '—'}, mainline-branch=${k.legacyConfig.mainlineBranch ?? '—'}）：保存本区后即覆盖到 kit.json，重跑初始化会自动删除旧文件`)),
            h('div', { style: { display: 'flex', gap: 14, alignItems: 'center', marginBottom: 8, fontSize: 12 } },
              ['auto', 'review'].map((m) => h('label', { key: m, style: { display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' } },
                h('input', { type: 'radio', name: 'hk-apply-mode', checked: applyMode === m, onChange: () => setApplyMode(m) }),
                h('span', null, m === 'auto' ? 'auto（CR PASS 直接进 TE）' : 'review（CR PASS 暂停等人工审查）'))),
            h('button', {
              style: S.btn(busy, true), disabled: busy,
              onClick: () => saveConfig({ applyMode }, '流程配置已保存'),
            }, '保存'))),
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, '任务收尾'),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
              '归档时如何集成代码。推送任务分支只推任务分支、不推基线，合入由你在 forge 上开 MR/PR 完成。收尾（资产推送、工作树解绑、spec/memory 门禁）由 PM 合并后运行 `/hk-archive <任务> --finish` 一次完成。'),
            ['push', 'off'].map((m) => h('label', { key: m, style: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, marginBottom: 6, cursor: 'pointer' } },
              h('input', { type: 'radio', name: 'hk-integration', checked: integration === m, onChange: () => setIntegration(m) }),
              h('span', null, m === 'push'
                ? '推送任务分支（推荐）：推到远端后由你开 MR/PR 合入'
                : '只归档文档：不动代码'))),
            k.worktree?.integration === 'local' && h('div', { style: { ...S.attn('warn'), marginBottom: 8 } },
              h('span', null, '🟠'),
              h('span', { style: { flex: 1 } },
                '旧配置 worktree.integration=local 已移除：只在本机合并不推送，团队看不到、也没人记得推。保存后改为 push；需要一次性本地合入用 `/hk-archive <任务> --merge`。')),
            h('button', {
              style: S.btn(busy, true), disabled: busy,
              onClick: () => saveConfig({ worktree: { integration } }, '任务收尾配置已保存'),
            }, '保存')),
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, '自动同步'),
            h('label', { style: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, marginBottom: 8, cursor: 'pointer' } },
              h('input', { type: 'checkbox', checked: autoSync, onChange: (e) => setAutoSync(e.target.checked) }),
              '收尾（--finish）时自动提交并推送资产'),
            h('button', { style: S.btn(busy, true), disabled: busy, onClick: () => saveConfig({ autoSync }, autoSync ? '已开启自动同步' : '已关闭自动同步') }, '保存')),
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, '上下文自动压缩'),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8, lineHeight: 1.6 } },
              '只作用于本工作区的 HK 任务会话（PM + Worker），不改 DSH 全局设置、不影响其他会话。'),
            h('label', { style: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, marginBottom: 8, cursor: 'pointer' } },
              h('input', { type: 'checkbox', checked: autoCompact, onChange: (e) => setAutoCompact(e.target.checked) }),
              '超过预算时自动压缩历史（默认开）'),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, marginBottom: 8 } },
              h('span', { style: { minWidth: 96, color: V.sub } }, '触发预算'),
              h('input', {
                style: { ...S.input, width: 140 }, value: compactBudget, placeholder: '20% 或 200000',
                onChange: (e) => setCompactBudget(e.target.value),
              }),
              h('span', { style: { color: V.sub } }, '窗口百分比或绝对 token')),
            h('label', { style: { display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12, marginBottom: 8, cursor: 'pointer' } },
              h('input', { type: 'checkbox', checked: turnStartCompact, onChange: (e) => setTurnStartCompact(e.target.checked), style: { marginTop: 2 } }),
              h('span', null, '轮首也检查（父会话刚派活、子会话还没起步时补压）',
                h('span', { style: { color: V.sub } }, '——更激进：上一轮之前的历史会折成摘要'))),
            h('button', {
              style: S.btn(busy, true), disabled: busy,
              onClick: () => saveConfig({ context: { autoCompact, budget: compactBudget.trim(), turnStartCompact } }, '上下文压缩配置已保存'),
            }, '保存')),
        ),

        // 模型 Tab
        tab === 'model' && h('div', null,
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, 'Worker 模型映射'),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8, lineHeight: 1.6 } },
              '本机覆盖优先于团队默认：本机角色 > 团队角色 > 本机逻辑名 > 团队逻辑名 > 会话默认。'),
            h('div', { style: { display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' } },
              [['local', '仅本机（推荐）'], ['team', '团队默认']].map(([scope, label]) =>
                h('button', {
                  key: scope,
                  style: {
                    ...S.btn(false), padding: '3px 10px', fontSize: 12, borderRadius: 14,
                    background: modelScope === scope ? V.brand : 'transparent',
                    color: modelScope === scope ? V.brandInvert : V.text,
                  },
                  onClick: () => setModelScope(scope),
                }, label))),
            h('div', { style: { fontSize: 12, color: modelScope === 'local' ? V.ok : V.warn, marginBottom: 8 } },
              modelScope === 'local'
                ? '只写入 .harness/local/models.json：不会提交、不会同步给团队。留空 = 全部使用团队默认。'
                : '写入 kit.json：会随团队资产仓库共享，改动前先和团队确认。'),
            modelScope === 'local' && teamModels.length > 0 && h('div', { style: { display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' } },
              h('button', { style: S.btn(false), onClick: copyTeamDefaults }, '从团队默认复制'),
              localModels.length > 0 && h('button', { style: S.btn(false), onClick: () => { setLocalModels([]); saveConfig({ localModels: {} }, '本机模型覆盖已清空'); } }, '清空本机覆盖')),
            modelScope === 'local' && localModels.length === 0 && teamModels.length > 0 &&
              h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
                `当前没有本机覆盖，全部使用团队默认（${teamModels.length} 条）。`),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
              '键支持角色名（优先）或逻辑名（fast / coding / reasoning）；未配置的角色走下一级或会话默认。'),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
              '推理等级随模型能力变化；新增默认 low，模型不支持时用该模型默认。'),
            editingModels.length === 0 && h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
              modelScope === 'local' ? '尚未添加本机覆盖，团队默认继续生效。' : '尚未配置团队默认，全部角色走默认模型。'),
            editingModels.map((m, i) => h('div', { key: i, style: { display: 'flex', gap: 6, marginBottom: 6, alignItems: 'center' } },
              // 角色名下拉：流程角色（BA/SA/Dev/CR/TE 等，宿主扫 agents/ 目录）+ 已映射的逻辑模型名 + 自由输入
              h(Combobox, {
                style: { width: 130 },
                value: m.name, placeholder: '角色名',
                options: [...new Set([
                  ...(config.roles ?? []).map((r) => r.role),
                  ...(config.presetModels ?? []).map((x) => x.name),
                ])],
                onChange: (v) => setEditingModels(editingModels.map((x, j) => j === i ? { ...x, name: v } : x)),
              }),
              modelScope === 'team' && localOverrideNames.has(m.name) &&
                h('span', { style: { fontSize: 11, color: V.warn, whiteSpace: 'nowrap' } }, '本机已覆盖'),
              modelScope === 'local' && teamDefaultNames.has(m.name) &&
                h('span', { style: { fontSize: 11, color: V.brand, whiteSpace: 'nowrap' } }, '覆盖团队'),
              // provider 下拉：宿主已注册的全部 LLM provider；切换时清空 model（避免脏组合）；已配置但不可用的值保留显示并标灰
              h('select', {
                style: { ...S.select, width: 110 },
                value: m.provider ?? '',
                onChange: (e) => setEditingModels(editingModels.map((x, j) => j === i ? { ...x, provider: e.target.value, model: '', reasoning_effort: '' } : x)),
              }, [
                h('option', { key: '', value: '' }, '（会话默认）'),
                ...(catalog ?? []).map((c) => h('option', { key: c.provider, value: c.provider }, c.provider)),
              ]),
              providerMissing(m) && h('span', { style: { fontSize: 11, color: V.warn } }, '原 provider 不可用，请重选'),
              // model 下拉：所选 provider 的模型清单 + 自由输入
              h(Combobox, {
                style: { flex: 1 },
                value: modelDisplayOf(m.provider, m.model), placeholder: '模型名',
                options: providerModelsOf(m.provider).map((mo) => modelOptionLabelOf(m.provider, mo)),
                onChange: (v) => setEditingModels(editingModels.map((x, j) => {
                  if (j !== i) return x;
                  const model = resolveModelInput(x.provider, v);
                  return { ...x, model, reasoning_effort: defaultEffort(x.provider, model) };
                })),
              }),
              // 推理等级：选项来自当前模型能力；不同厂商不是同一套枚举（DeepSeek off/low/high/max，
              // 其他模型可能 minimal/low/medium/high 或没有），不在这里硬编码“通用等级”。
              h('select', {
                style: { ...S.select, width: 100 },
                title: m.reasoning_effort ? `reasoning_effort=${m.reasoning_effort}` : '该模型未声明推理等级，使用默认',
                value: m.reasoning_effort ?? '',
                onChange: (e) => setEditingModels(editingModels.map((x, j) => j === i ? { ...x, reasoning_effort: e.target.value } : x)),
              }, [
                h('option', { key: '', value: '' }, '默认'),
                ...reasoningEfforts(m.provider, m.model).map((e) => h('option', { key: e.id, value: e.id }, e.name || e.id)),
                ...(m.reasoning_effort && !reasoningEfforts(m.provider, m.model).some((e) => e.id === m.reasoning_effort)
                  ? [h('option', { key: '__missing', value: m.reasoning_effort }, `⚠ ${m.reasoning_effort}`)] : []),
              ]),
              h('button', { style: S.iconBtn, title: '删除', onClick: () => setEditingModels(editingModels.filter((_, j) => j !== i)) }, '×'))),
            (catalog ?? []).length === 0 && h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } }, '未发现可用模型清单（宿主未注册 LLM 或接口不可用），仍可手动输入'),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
              h('button', { style: S.btn(false), onClick: () => setEditingModels([...editingModels, { name: '', provider: '', model: '', reasoning_effort: '' }]) }, '＋ 添加映射'),
              h('button', {
                style: S.btn(busy || editingModels.some((m) => !m.name.trim() || !m.model.trim() || providerMissing(m)), true),
                disabled: busy || editingModels.some((m) => !m.name.trim() || !m.model.trim() || providerMissing(m)),
                onClick: () => saveConfig({
                  [modelScope === 'local' ? 'localModels' : 'models']: Object.fromEntries(editingModels.map((m) => [m.name.trim(), {
                    ...(m.provider.trim() ? { provider: m.provider.trim() } : {}),
                    model: m.model.trim(),
                    ...(m.reasoning_effort ? { reasoning_effort: m.reasoning_effort } : {}),
                  }])),
                }, modelScope === 'local' ? '本机模型覆盖已保存' : '团队模型映射已保存'),
              }, modelScope === 'local' ? '保存本机覆盖' : '保存团队默认'))),
        ),

        // IM 通知 Tab
        tab === 'im' && h('div', null,
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, 'IM 通知（审批桥接）'),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 12, lineHeight: 1.6 } },
              '配置后，Harness Kit 的审批/澄清问题会推送到 IM，点击按钮即可远程决策。配置只保存在本机（.harness/local/im-config.json），不会提交到团队资产仓库。'),
            imConfig === null && h('div', { style: { fontSize: 12, color: V.sub } }, '正在读取 IM 配置…'),
            imConfig && h('div', null,
              // 飞书配置卡片
              h('div', { style: { marginBottom: 12, padding: 12, border: `1px solid ${V.border}`, borderRadius: 8 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
                  h('span', { style: { fontSize: 14, fontWeight: 600 } }, '飞书'),
                  h('span', { style: { fontSize: 11, color: V.sub } }, '（推荐）'),
                  imConfig.channels?.feishu?.enabled && h('span', { style: { fontSize: 11, color: V.ok } }, '● 已启用')),
                h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
                  '需要一个企业/团队租户下的飞书企业自建应用（免费）。个人版飞书租户会被平台策略拒绝（21001），无法获取 tenant_access_token。配置一次即可长期使用；长连接模式不需要公网 IP。'),
                h('button', {
                  style: { ...S.btn(false), fontSize: 12, marginBottom: 10 },
                  onClick: () => setFeishuGuideOpen(!feishuGuideOpen),
                }, feishuGuideOpen ? '收起配置步骤 ▲' : '查看配置步骤（含权限/事件/发布）▼'),
                feishuGuideOpen && h('div', { style: { background: V.bg, border: `1px solid ${V.border}`, borderRadius: 6, padding: 10, marginBottom: 10, fontSize: 12, lineHeight: 1.75, color: V.text } },
                  h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '飞书后台配置步骤（按顺序做）'),
                  h('div', { style: { padding: 8, marginBottom: 8, borderRadius: 6, background: `color-mix(in srgb, ${V.warn} 12%, transparent)`, border: `1px solid color-mix(in srgb, ${V.warn} 35%, transparent)` } },
                    h('div', { style: { fontWeight: 600, marginBottom: 3 } }, '0. 个人版账号：先创建企业租户（只需一次，已有企业跳过）'),
                    h('div', null, '打开 ', h('a', { href: 'https://admin.feishu.cn/', target: '_blank', rel: 'noreferrer', style: { color: V.brand } }, '飞书管理后台'), ' → 用手机号登录 → 创建企业/团队，填写企业名称和人员规模。只有自己也能免费创建，不需要营业执照或企业认证。'),
                    h('div', null, '创建后切换到该企业；确认开发者后台右上角显示的是企业名称。旧应用不会迁移，必须在这个企业下重新创建「企业自建应用」。'),
                    h('div', { style: { color: V.err } }, '如果跳过这一步，个人租户下即使应用类型选「企业自建应用」，获取 tenant_access_token 仍会报 21001。')),
                  h('div', { style: { color: V.sub, marginBottom: 6 } }, '官方图文教程（含后台截图）：',
                    h('a', { href: 'https://open.feishu.cn/document/home/introduction-to-custom-app-development/self-built-application-development-process', target: '_blank', rel: 'noreferrer', style: { color: V.brand } }, '创建应用'), ' · ',
                    h('a', { href: 'https://open.feishu.cn/document/ukTMukTMukTM/uQjN3QjL0YzN04CN2cDN', target: '_blank', rel: 'noreferrer', style: { color: V.brand } }, '权限管理'), ' · ',
                    h('a', { href: 'https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case', target: '_blank', rel: 'noreferrer', style: { color: V.brand } }, '长连接配置')),
                  h('div', null, '1. 打开 ', h('a', { href: 'https://open.feishu.cn/app', target: '_blank', rel: 'noreferrer', style: { color: V.brand } }, '飞书开放平台 → 开发者后台'), '，登录后点「创建应用」→「企业自建应用」，填名称和图标。'),
                  h('div', null, '2. 左侧「添加应用能力」→ 开启「机器人」。'),
                  h('div', null, '3. 左侧「权限管理」→ 搜索并开通：'),
                  h('div', { style: { paddingLeft: 14, color: V.sub } },
                    h('div', null, '• im:message（发送消息）'),
                    h('div', null, '• im:message:readonly（读取单聊/群聊消息）'),
                    h('div', null, '• contact:contact.base:readonly（读取用户基础信息，用于一键获取 Open ID）')),
                  h('div', { style: { color: V.warn } }, '   开通权限后必须「创建版本并发布」才生效。'),
                  h('div', null, '4. 左侧「事件与回调」→「事件配置」→ 订阅方式选「使用长连接接收事件」→ 点「添加事件」，搜索并添加 im.message.receive_v1（接收消息）。'),
                  h('div', null, '5. 同一页切到「回调配置」→ 订阅方式选「使用长连接接收回调」→ 点「添加回调」，搜索并添加 card.action.trigger（卡片回传交互）。'),
                  h('div', null, '6. 左侧「版本管理与发布」→「创建版本」→ 申请发布；可用范围选「部分成员」，只勾选你自己（或测试人员）。'),
                  h('div', null, '7. 左侧「凭证与基础信息」→ 复制 App ID 和 App Secret，填到下面的输入框。'),
                  h('div', null, '8. 点「一键获取 Open ID」；如果提示没有用户，先在飞书里搜索这个机器人并发一条私聊消息，再点一次。'),
                  h('div', null, '9. 点「保存飞书配置」→「发送测试消息」。飞书收到测试卡片即配置成功。'),
                  h('div', { style: { marginTop: 6, color: V.sub } },
                    '常见问题：① 收不到消息 → 检查事件订阅是否为长连接、应用是否已发布；② 权限报错 → 开通权限后重新发布版本；③ 一键获取失败 → 确认 contact:contact.base:readonly 已开通且可用范围包含你；④ 报 21001 / platform policy → 个人版租户不支持，请换企业/团队租户；企业租户请管理员检查应用发布状态与安全策略。'),
                  h('div', { style: { marginTop: 4, color: V.sub } },
                    '说明：飞书后台按钮位置可能随版本变化，以上步骤对应 2026-11 版；以官方页面为准。')),
                h('label', { style: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, marginBottom: 8, cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox',
                    checked: imConfig.channels?.feishu?.enabled === true,
                    disabled: imBusy,
                    onChange: (e) => toggleFeishuEnabled(e.target.checked),
                  }),
                  '启用飞书审批通知'),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 } },
                  h('span', { style: { minWidth: 96, fontSize: 12, color: V.sub } }, 'App ID'),
                  h('input', { style: { ...S.input, flex: 1 }, placeholder: 'cli_xxx', value: imConfig.channels?.feishu?.appId ?? '', onChange: (e) => setImChannel('feishu', { appId: e.target.value }) })),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 } },
                  h('span', { style: { minWidth: 96, fontSize: 12, color: V.sub } }, 'App Secret'),
                  h('input', { style: { ...S.input, flex: 1 }, type: 'password', placeholder: '••••••••', value: imConfig.channels?.feishu?.appSecret ?? '', onChange: (e) => setImChannel('feishu', { appSecret: e.target.value }) })),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 } },
                  h('span', { style: { minWidth: 96, fontSize: 12, color: V.sub } }, '目标 Open ID'),
                  h('input', { style: { ...S.input, flex: 1 }, placeholder: 'ou_xxx（审批卡片发送对象）', value: imConfig.channels?.feishu?.targetOpenId ?? '', onChange: (e) => setImChannel('feishu', { targetOpenId: e.target.value }) }),
                  h('button', { style: S.btn(imBusy || !imConfig.channels?.feishu?.appId || !imConfig.channels?.feishu?.appSecret), disabled: imBusy || !imConfig.channels?.feishu?.appId || !imConfig.channels?.feishu?.appSecret, onClick: fetchFeishuOpenId }, '一键获取')),
                h('div', { style: { fontSize: 11, color: V.sub, marginBottom: 6 } },
                  '只允许你本人处理审批，不需要配置白名单。目标 Open ID 就是你的飞书用户 ID。'),
                h('div', { style: { fontSize: 11, color: V.warn, marginBottom: 6 } },
                  '测试消息只验证 App 凭据和目标 Open ID；审批推送还需要勾选「启用飞书审批通知」。勾选/取消会立即保存，不需要再点保存。'),
                h('div', { style: { fontSize: 11, color: V.sub, marginBottom: 6 } },
                  'App ID / App Secret / 目标 Open ID 修改后仍需点「保存飞书配置」；启用开关切换会立即保存。'),
                h('div', { style: { fontSize: 11, color: V.sub, marginBottom: 6 } },
                  '推送范围包括 HK 审批、DSH 提问和 DSH 工具权限弹窗（如 danger-full-access）；Web 与飞书先答先得，飞书「允许一次」只对本次操作生效。'),
                h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
                  h('button', { style: S.btn(imBusy, true), disabled: imBusy, onClick: saveImConfig }, '保存飞书配置'),
                  h('button', { style: S.btn(imBusy || !imConfig.channels?.feishu?.targetOpenId), disabled: imBusy || !imConfig.channels?.feishu?.targetOpenId, onClick: () => testImChannel('feishu') }, '发送测试消息'))),
              // 通用设置
              h('div', { style: { marginBottom: 12, padding: 12, border: `1px solid ${V.border}`, borderRadius: 8 } },
                h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 8 } }, '通用'),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 } },
                  h('span', { style: { minWidth: 96, fontSize: 12, color: V.sub } }, '审批过期时间'),
                  h('select', { style: { ...S.select, width: 140 }, value: String(imConfig.approvalExpiryMinutes ?? 120), onChange: (e) => setImConfig({ ...imConfig, approvalExpiryMinutes: Number(e.target.value) }) },
                    h('option', { value: '30' }, '30 分钟'),
                    h('option', { value: '60' }, '1 小时'),
                    h('option', { value: '120' }, '2 小时'),
                    h('option', { value: '360' }, '6 小时'),
                    h('option', { value: '1440' }, '24 小时'))),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 } },
                  h('span', { style: { minWidth: 96, fontSize: 12, color: V.sub } }, '权限审批过期'),
                  h('select', { style: { ...S.select, width: 140 }, value: String(imConfig.permissionExpiryMinutes ?? 10), onChange: (e) => setImConfig({ ...imConfig, permissionExpiryMinutes: Number(e.target.value) }) },
                    h('option', { value: '5' }, '5 分钟'),
                    h('option', { value: '10' }, '10 分钟（默认）'),
                    h('option', { value: '15' }, '15 分钟'),
                    h('option', { value: '30' }, '30 分钟'))),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 } },
                  h('span', { style: { minWidth: 96, fontSize: 12, color: V.sub } }, '审批日志保留'),
                  h('select', { style: { ...S.select, width: 140 }, value: String(imConfig.auditRetentionDays ?? 15), onChange: (e) => setImConfig({ ...imConfig, auditRetentionDays: Number(e.target.value) }) },
                    h('option', { value: '15' }, '15 天（默认）'),
                    h('option', { value: '30' }, '30 天'),
                    h('option', { value: '90' }, '90 天'))),
                h('button', { style: S.btn(imBusy, true), disabled: imBusy, onClick: saveImConfig }, '保存通用设置')),
              // 企微/钉钉占位
              h('div', { style: { marginBottom: 12, padding: 12, border: `1px solid ${V.border}`, borderRadius: 8, opacity: 0.6 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
                  h('span', { style: { fontSize: 14, fontWeight: 600 } }, '企业微信'),
                  h('span', { style: { fontSize: 11, color: V.sub } }, '（待审批）')),
                h('div', { style: { fontSize: 12, color: V.sub } },
                  '需要企业微信管理员创建智能机器人并开启 API 模式。审批通过后开放配置。')),
              h('div', { style: { marginBottom: 12, padding: 12, border: `1px solid ${V.border}`, borderRadius: 8, opacity: 0.6 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 } },
                  h('span', { style: { fontSize: 14, fontWeight: 600 } }, '钉钉'),
                  h('span', { style: { fontSize: 11, color: V.sub } }, '（规划中）')),
                h('div', { style: { fontSize: 12, color: V.sub } },
                  '需要钉钉企业内部应用，使用 Stream 模式。后续版本支持。')),
              // 审计日志：仅诊断用，默认折叠
              h('div', { style: { marginBottom: 8 } },
                h('button', {
                  style: { ...S.btn(false), fontSize: 12 },
                  onClick: () => { setShowAudit((v) => !v); if (!showAudit) loadImAudit(); },
                }, showAudit ? '收起审批记录 ▲' : '查看审批记录（诊断用）▼')),
              showAudit && h('div', { style: { padding: 12, border: `1px solid ${V.border}`, borderRadius: 8 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
                  h('span', { style: { fontSize: 13, fontWeight: 600 } }, '审批记录'),
                  h('button', { style: S.btn(false), onClick: loadImAudit }, '刷新')),
                imAudit.length === 0 && h('div', { style: { fontSize: 12, color: V.sub } }, '暂无审批记录。'),
                imAudit.slice(0, 20).map((e, i) => h('div', { key: i, style: { fontSize: 11, color: V.sub, fontFamily: 'monospace', marginBottom: 2 } },
                  `${(e.at ?? '').slice(0, 19).replace('T', ' ')}  ${e.type ?? '-'}  ${e.approvalId ?? ''}  ${e.result ?? ''}${e.error ? `  · ${e.error}` : ''}`))))),
        ),

        // 高级 Tab
        tab === 'advanced' && h('div', null,
          ws?.slots && Object.keys(ws.slots).length > 0 && h('div', { style: S.section },
            h('div', { style: S.secTitle }, '工作区池（本机）'),
            Object.entries(ws.slots).map(([repo, arr]) => h('div', { key: repo, style: { fontSize: 12, marginBottom: 6 } },
              h('div', { style: { fontWeight: 600, marginBottom: 2 } }, repo),
              arr.length === 0 && h('div', { style: { color: V.sub } }, '无 slot（并发任务出现时自动创建）'),
              arr.map((s) => h('div', { key: s.slot, style: { marginBottom: 3 } },
                h('div', { style: { color: s.state === 'stale-unmerged' ? V.warn : V.sub } },
                  `${s.slot}：${s.state === 'stale-unmerged' ? '⚠ 保留未释放' : `任务 ${s.task}`} · ${s.branch}`),
                // 完整路径（点击复制，方便直接 cd/在文件管理器打开）
                h('div', {
                  style: { fontFamily: 'monospace', fontSize: 11, color: V.sub, wordBreak: 'break-all', cursor: 'copy' },
                  title: '点击复制完整路径',
                  onClick: () => { try { navigator.clipboard?.writeText(`${ws.path}/.worktrees/${repo}/${s.slot}`); toast('路径已复制'); } catch { /* 剪贴板不可用时无操作 */ } },
                }, `${ws.path}/.worktrees/${repo}/${s.slot}`)))))),
          // 本机开发配置：只存在于本机的配置（数据库密码/端口/证书等）需要带到并行工作区。
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, '本机开发配置'),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8, lineHeight: 1.6 } },
              '有些配置文件只存在于你的电脑（例如数据库密码、端口、私有证书），不会提交到代码仓库。确认一次后，新建的并行工作区会自动带上它们；只在本机复制，不会提交或上传。'),
            local === null && h('div', { style: { fontSize: 12, color: V.sub } }, '正在查找本机配置文件…'),
            local && (local.sources ?? []).length === 0 && h('div', { style: { fontSize: 12, color: V.sub } }, '还没有登记代码仓库。'),
            local && (local.sources ?? []).map((s) => {
              const pending = (s.candidates ?? []).filter((c) => c.pending);
              return h('div', { key: s.name, style: { marginBottom: 10, paddingBottom: 8, borderBottom: `1px solid ${V.border}` } },
                h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 3 } },
                  `${s.name}：已同步 ${s.approved.length} 个，待处理 ${pending.length} 个`),
                s.approved.length > 0 && h('details', { style: { marginBottom: 6 } },
                  h('summary', { style: { fontSize: 11, color: V.sub, cursor: 'pointer', userSelect: 'none' } },
                    `查看已同步文件（${s.approved.length}）`),
                  h('div', { style: { maxHeight: 160, overflowY: 'auto', border: `1px solid ${V.border}`, borderRadius: 6, padding: '4px 6px', marginTop: 4 } },
                    s.approved.map((p) => h('div', {
                      key: p,
                      title: p,
                      style: { fontFamily: 'monospace', fontSize: 11, color: V.sub, wordBreak: 'break-all', padding: '1px 0' },
                    }, p)))),
                pending.length === 0 && s.approved.length > 0 && h('div', { style: { fontSize: 11, color: V.ok } }, '本机配置已同步。'),
                pending.length === 0 && s.approved.length === 0 && h('div', { style: { fontSize: 11, color: V.sub } }, '没有发现需要同步的本机文件。'),
                pending.length > 0 && (() => {
                  const selected = new Set(localSel[s.name] ?? []);
                  const selectedPending = pending.filter((c) => selected.has(c.path));
                  return h('div', null,
                    h('div', { style: { maxHeight: 230, overflowY: 'auto', border: `1px solid ${V.border}`, borderRadius: 6, padding: '4px 6px', marginBottom: 6 } },
                      pending.map((c) => h('label', {
                        key: c.path,
                        style: { display: 'flex', gap: 6, alignItems: 'flex-start', fontSize: 11, color: V.sub, marginBottom: 3, cursor: 'pointer' },
                        title: c.path,
                      },
                        h('input', { type: 'checkbox', checked: selected.has(c.path), onChange: (e) => toggleLocal(s.name, c.path, e.target.checked) }),
                        h('span', { style: { color: c.reason === 'high' ? V.warn : V.sub, whiteSpace: 'nowrap' } }, c.reason === 'high' ? '建议同步' : '可选'),
                        h('span', { style: { fontFamily: 'monospace', wordBreak: 'break-all' } }, c.path)))),
                    h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                      h('button', { style: S.btn(localBusy || selectedPending.length === 0, true), disabled: localBusy || selectedPending.length === 0, onClick: () => localAction(s.name, 'approve', selectedPending.map((c) => c.path)) }, `同步选中（${selectedPending.length}）`),
                      h('button', { style: S.btn(localBusy), disabled: localBusy, onClick: () => localAction(s.name, 'approve', pending.map((c) => c.path)) }, '同步全部'),
                      h('button', { style: S.btn(localBusy), disabled: localBusy, onClick: () => localAction(s.name, 'skip', pending.map((c) => c.path)) }, '暂不同步')));
                })());
            })),
          h('div', { style: S.section },
            h('div', { style: S.secTitle }, '初始化与子工程'),
            h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
              '重跑初始化是幂等的：补齐骨架 / 模板 / 脚本并重新扫描子工程，不覆盖已有内容。资产换绑、解绑、删除子工程仍请在会话中执行 /hk-init、/hk-setup。'),
            initGap && h('div', { style: { ...S.attn('warn'), marginBottom: 8 } },
              h('span', null, '🟠'),
              h('span', { style: { flex: 1 } }, initGap.text),
              h('button', { style: S.btn(busy, true), disabled: busy, onClick: onOrchestrate }, '启动初始化编排')),
            (ws?.initGaps ?? []).length > 0 && h('div', { style: { fontSize: 11, color: V.sub, marginBottom: 8 } },
              (ws.initGaps ?? []).map((g) => h('div', { key: `${g.kind}:${g.repo ?? 'root'}`, style: { marginBottom: 2 } },
                `• ${g.label}（${g.kind === 'build-json' ? 'build.json 可补齐' : '需初始化编排生成'}）`))),
            ws?.init && !ws.init.done && h('div', { style: { ...S.attn('warn'), marginBottom: 8 } },
              h('span', null, '🔧'),
              h('span', { style: { flex: 1 } }, `初始化进行中：${ws.init.stage}${ws.init.detail ? ` — ${ws.init.detail}` : ''}（刷新不影响，完成后再重跑以免重复克隆）`)),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h('button', { style: S.btn(busy || (ws?.init && !ws.init.done), true), disabled: busy || !!(ws?.init && !ws.init.done), title: ws?.init && !ws.init.done ? '初始化进行中，请等待完成' : undefined, onClick: () => runInit({}, '骨架/脚本已幂等补齐（子工程文档由初始化编排生成）') }, '重跑初始化'),
              h(AddSourceForm, { busy, onSubmit: (spec) => runInit({ sources: [spec] }, `子工程 ${spec.name || spec.url} 已登记`) }))),
        ),
      );
    }

    // ---------- Combobox：可输入 + 可下拉选择（解决原生 datalist 点击无反应问题） ----------
    function Combobox({ value, onChange, options = [], placeholder = '', style: extraStyle, suggest }) {
      const wrapRef = useRef(null);
      const [open, setOpen] = useState(false);
      const filtered = (suggest ?? options).filter((o) => !value || o.toLowerCase().includes(value.toLowerCase()));
      useEffect(() => {
        if (!open) return undefined;
        const close = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
        document.addEventListener('mousedown', close);
        return () => document.removeEventListener('mousedown', close);
      }, [open]);
      return h('div', { ref: wrapRef, style: { position: 'relative', ...extraStyle } },
        h('input', {
          style: { ...S.input, width: '100%' }, value, placeholder,
          onChange: (e) => { onChange(e.target.value); setOpen(true); },
          onFocus: () => setOpen(true),
        }),
        h('button', {
          type: 'button', title: '选择',
          style: { position: 'absolute', right: 3, top: '50%', transform: 'translateY(-50%)', width: 22, height: 22, border: 'none', background: 'transparent', color: V.sub, cursor: 'pointer', fontSize: 10, padding: 0 },
          onClick: (e) => { e.preventDefault(); setOpen(!open); },
        }, open ? '▴' : '▾'),
        open && h('div', {
          style: { position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 40, maxHeight: 200, overflowY: 'auto', background: V.bg, border: `1px solid ${V.border2}`, borderRadius: 8, boxShadow: V.modalShadow, marginTop: 2 },
        }, filtered.length === 0
          ? h('div', { style: { padding: '6px 8px', fontSize: 12, color: V.sub } }, '无匹配项')
          : filtered.map((o) => h('div', {
              key: o, onClick: () => { onChange(o); setOpen(false); },
              style: { padding: '4px 8px', fontSize: 12, cursor: 'pointer', color: V.text, fontFamily: 'monospace', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
              onMouseEnter: (e) => { e.currentTarget.style.background = V.brand; e.currentTarget.style.color = V.brandInvert; },
              onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = V.text; },
            }, o))));
    }

    // ---------- 工作区开通引导（新建 / 打开已有） ----------
    const ROLE_OPTIONS = ['backend', 'frontend', 'app'];
    const EMPTY_SOURCE = { url: '', name: '', path: '', role: '', branch: '' };
    // path 派生预览（后端 addSource 同款规则）：显式 role 在批次内唯一 → services/<role>；否则 services/<仓名>
    const repoBaseName = (url) => (url.trim().split('/').pop() || '').replace(/\.git$/, '');
    const derivePathHint = (s, siblings = []) => {
      const role = (s.role ?? '').trim();
      if (role && !siblings.some((o) => o !== s && (o.role ?? '').trim() === role)) return `services/${role}`;
      return `services/${repoBaseName(s.url || '') || '<仓名>'}`;
    };

    // 目录预检结果行（新建向导用）
    function InspectLine({ info, registered }) {
      if (!info || !info.path) return null;
      if (!info.exists) return h('div', { style: { fontSize: 12, color: V.err, marginTop: 6 } }, '目录不存在，请先在本地创建');
      if (!info.isDir) return h('div', { style: { fontSize: 12, color: V.err, marginTop: 6 } }, '该路径不是目录');
      const bits = [];
      if (info.hasKit) bits.push(['✓ 已初始化（.harness/kit.json）', V.ok]);
      else if (info.hasHarness) bits.push(['⚠ 已有 .harness 但缺 kit.json（提交时自动补齐）', V.warn]);
      else bits.push(['未初始化', V.sub]);
      if (registered) bits.push([`已注册：${registered.title || registered.id}`, V.brand]);
      return h('div', { style: { fontSize: 12, color: V.sub, marginTop: 6 } },
        bits.map(([t, c], i) => h('span', { key: i, style: { color: c, marginRight: 10 } }, t)));
    }

    function OnboardView({ mode, setMode, canClose, onClose, uiWorkspace, toast, busy, setBusy, pickDirectory, initialPath, onDone, onSwitchToNew }) {
      const head = h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, margin: '12px 0' } },
        (mode !== 'choice' || canClose) && h('button', { style: S.iconBtn, onClick: () => (mode === 'choice' ? onClose() : setMode('choice')) }, '←'),
        h('span', { style: S.hTitle }, mode === 'new' ? '新建 Harness 工作区' : mode === 'open' ? '打开已有工作区' : '开始使用 Harness'));
      if (mode === 'new') {
        return h('div', null, head,
          h(NewWorkspaceForm, { uiWorkspace, toast, busy, setBusy, pickDirectory, initialPath, onDone, onFinish: onClose, onBack: () => setMode('choice') }));
      }
      if (mode === 'open') {
        return h('div', null, head,
          h(OpenWorkspaceForm, { toast, busy, setBusy, pickDirectory, onDone, onFinish: onClose, onBack: () => setMode('choice'), onSwitchToNew }));
      }
      return h('div', null, head,
        h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 12 } },
          '把任意本地目录开通为 Harness 作战室：登记到 DSH、物化 .harness 资产、登记子工程，全程在面板完成。'),
        h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap' } },
          h('div', { style: S.obCard, onClick: () => setMode('new') },
            h('div', { style: { fontSize: 22 } }, '🆕'),
            h('div', { style: { ...S.secTitle, margin: '6px 0 4px' } }, '新建工作区'),
            h('div', { style: { fontSize: 12, color: V.sub } },
              '选择一个本地目录（可以是空目录），通过向导表单完成初始化：资产仓库绑定 + 子工程登记（等价 /hk-init 与 /hk-setup）。')),
          h('div', { style: S.obCard, onClick: () => setMode('open') },
            h('div', { style: { fontSize: 22 } }, '📂'),
            h('div', { style: { ...S.secTitle, margin: '6px 0 4px' } }, '打开已有工作区'),
            h('div', { style: { fontSize: 12, color: V.sub } },
              '选择已初始化的 Harness 工作区目录（须包含 .harness/kit.json），直接接入作战室面板。'))));
    }

    // 新建向导：目录 → 资产仓库 → 子工程 → 提交（create + init），成功后出报告与后续动作
    function NewWorkspaceForm({ uiWorkspace, toast, busy, setBusy, pickDirectory, initialPath, onDone, onFinish, onBack }) {
      const [wsPath, setWsPath] = useState(initialPath ?? '');
      const [info, setInfo] = useState(null); // {inspect, registered}
      const [mode, setMode] = useState('local');
      const [assetUrl, setAssetUrl] = useState('');
      const [assetBranch, setAssetBranch] = useState('');
      const [sources, setSources] = useState(() => [{ ...EMPTY_SOURCE }]);
      const [err, setErr] = useState(null);
      const [result, setResult] = useState(null); // {report, wsId, sources, sourceErrors, verification}
      const [progress, setProgress] = useState(null); // 初始化进度 {stage, detail, startedAt, done}
      const pollRef = useRef(null);
      // 环境预检：提交前暴露 git / Python 3 缺失项，并给出对应平台的安装命令。
      const [env, setEnv] = useState(null);
      const [envBusy, setEnvBusy] = useState(false);
      const checkEnv = useCallback(async () => {
        setEnvBusy(true);
        try {
          const j = await fetch('/harness-kit/env').then((r) => r.json());
          setEnv(j.ok ? j : { error: j.error || '检查失败' });
        } catch (e) {
          setEnv({ error: String(e?.message || e) });
        } finally {
          setEnvBusy(false);
        }
      }, []);
      useEffect(() => { void checkEnv(); }, [checkEnv]);

      const doInspect = useCallback((p) => {
        if (!p || !p.trim()) { setInfo(null); return; }
        fetch('/harness-kit/workspace/inspect', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: p.trim() }),
        }).then((r) => r.json()).then((j) => { if (j.ok) setInfo(j); }).catch(() => {});
      }, []);
      useEffect(() => { if (initialPath) doInspect(initialPath); }, []); // 来自「打开」转「新建」的预填目录

      const pick = async () => {
        const p = await pickDirectory();
        if (p) { setWsPath(p); doInspect(p); }
        else if (!globalThis.__DSH_DIRECTORY_PICKER__?.pick && !uiWorkspace?.pickDirectory) {
          toast('当前宿主不支持目录选择器，请手工输入绝对路径', false);
        }
      };

      const setSrc = (i, patch) => setSources((ss) => ss.map((x, j) => (j === i ? { ...x, ...patch } : x)));
      // url 失焦时只补名称（从 url 取仓名）。
      // 路径不预填实值——留空的 path 由后端按「role → services/<role>」派生，placeholder 实时预览；
      // 角色不自动猜——角色必选，由人显式确认（2026-11-17 定：猜测会把 path 实值写死成仓名，选角色后不生效）
      const derive = (i) => setSources((ss) => ss.map((x, j) => {
        if (j !== i) return x;
        const name = x.name.trim() || (x.url.trim() ? x.url.trim().split('/').pop().replace(/\.git$/, '') : '');
        const next = { ...x };
        if (!next.name.trim() && name) next.name = name;
        return next;
      }));

      const submit = async () => {
        setErr(null); setBusy(true); setProgress(null);
        try {
          const post = (url, body) => fetch(url, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
          }).then((r) => r.json());
          // ① 预检：目录必须已存在
          const ij = await post('/harness-kit/workspace/inspect', { path: wsPath.trim() });
          if (!ij.ok || !ij.inspect.isDir) throw new Error(ij.inspect?.exists ? '该路径不是目录' : '目录不存在，请先在本地创建');
          // ② 注册（幂等：已注册直接复用）
          let reg = ij.registered;
          if (!reg) {
            const cj = await post('/harness-kit/workspace/create', { path: wsPath.trim() });
            if (!cj.ok) throw new Error(cj.error || '注册工作区失败');
            reg = cj.workspace;
          }
          // ③ 初始化：宿主异步任务化——POST 立即返回，后台执行 + 进度轮询。
          // 这样大仓克隆（十几分钟）期间刷新/重载页面都不会中断任务（旧实现挂在单请求上，
          // 一刷新就报 "Failed to fetch"，2026-11-17 事故）。
          const j = await post('/harness-kit/workspace/init', {
            workspace: reg.id,
            assets: {
              mode,
              ...(mode === 'url' ? { url: assetUrl.trim() } : {}),
              ...(assetBranch.trim() ? { branch: assetBranch.trim() } : {}),
            },
            sources: sources.filter((s) => s.url.trim()).map((s) => {
              const spec = { url: s.url.trim() };
              for (const k of ['name', 'path', 'role', 'branch']) if (s[k].trim()) spec[k] = s[k].trim();
              return spec;
            }),
          });
          if (!j.ok) throw new Error(j.error || '初始化失败');
          const final = await new Promise((resolve, reject) => {
            let settled = false;
            let missingSince = null;
            const deadline = Date.now() + 30 * 60 * 1000;
            const timer = setInterval(async () => {
              try {
                if (Date.now() > deadline) {
                  if (!settled) {
                    settled = true;
                    clearInterval(timer);
                    reject(new Error('初始化超过 30 分钟仍未完成。请检查 DSH 是否重启、网络/凭据是否阻塞；到「配置」页查看进度或重跑初始化。'));
                  }
                  return;
                }
                const p = await fetch(`/harness-kit/workspace/init-progress?workspace=${encodeURIComponent(reg.id)}`, { cache: 'no-store' }).then((r) => r.json());
                if (!p.ok || !p.progress) {
                  if (!missingSince) missingSince = Date.now();
                  // 宿主重启会丢掉内存中的初始化进度；不要无限显示“初始化中”。
                  if (!settled && Date.now() - missingSince > 15_000) {
                    settled = true;
                    clearInterval(timer);
                    reject(new Error('初始化进度丢失（DSH 可能已重启）。请到「配置」页查看当前状态，或重跑初始化；已克隆的目录会跳过。'));
                  }
                  return;
                }
                missingSince = null;
                setProgress(p.progress);
                if (p.progress.done && !settled) {
                  settled = true;
                  clearInterval(timer);
                  if (p.progress.error) reject(new Error(p.progress.error));
                  else resolve(p.progress.result ?? null);
                }
              } catch { /* 单次轮询失败继续（任务在宿主侧照常执行） */ }
            }, 800);
            pollRef.current = timer;
          });
          if (!final) throw new Error('初始化状态丢失，请到「配置」页重跑初始化查看结果');
          setResult({ report: final.report, wsId: reg.id, sources: final.sources ?? [], sourceErrors: final.sourceErrors ?? [], verification: final.verification ?? null });
          onDone(reg.id);
          toast('初始化完成');
        } catch (e) { setErr(String(e?.message || e)); }
        finally {
          if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
          setBusy(false);
        }
      };

      // 初始化编排（steer）需要活会话：打开工作区会话后转发 /hk-init
      const steer = () => {
        const wsId = result.wsId;
        onFinish();
        if (uiWorkspace?.openWorkspace) { try { uiWorkspace.openWorkspace(wsId); } catch { /* 忽略 */ } }
        toast('正在打开会话并提交初始化编排…');
        setTimeout(() => {
          fetch('/harness-kit/command', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspace: wsId, line: '/hk-init' }),
          }).then((r) => r.json()).then((j) => {
            if (j.ok && j.sessionId) { try { uiWorkspace?.openSession?.(j.sessionId); } catch { /* 忽略 */ } }
            toast(j.ok ? '初始化编排已提交 PM（探测子工程 → 生成文档 / 索引）' : (j.error || '提交失败'), j.ok);
          }).catch((e) => toast(e.message, false));
        }, 2500);
      };

      if (result) {
        const verification = result.verification;
        const ready = !verification || verification.ok;
        const hasWarnings = (verification?.warnings ?? 0) > 0;
        return h('div', null,
          h('div', { style: { fontSize: 16, marginBottom: 4 } },
            !ready ? '⚠️ 工作区已创建，但自动验收有未通过项' : hasWarnings ? '✅ 工作区已就绪（有提醒）' : '✅ 工作区已就绪'),
          h('div', { style: S.pre }, result.report),
          result.sourceErrors.length > 0 && h('div', { style: { fontSize: 12, color: V.warn, marginTop: 6 } },
            `部分子工程登记失败：${result.sourceErrors.join('；')}`),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 12 } },
            result.sources.length > 0 && h('button', { style: S.btn(false, true), onClick: steer },
              '启动初始化编排（文档生成 + 编译启动验证）'),
            h('button', { style: S.btn(false), onClick: onFinish }, '进入作战室')));
      }

      const submitDisabled = busy || !wsPath.trim()
        || (mode === 'url' && !assetUrl.trim())
        || !!(info && info.inspect && info.inspect.path && !info.inspect.isDir)
        // 角色强制确认（2026-11-17 定）：登记的每个仓库必须显式选角色，不再静默自动推断
        || sources.some((s) => s.url.trim() && !s.role.trim())
        || sources.some((s) => s.url.trim() && !s.branch.trim());

      // 环境检查卡片：缺失项直接给安装命令，安装后点「重新检查」
      const envCard = h('div', { style: S.section },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 } },
          h('div', { style: { ...S.secTitle, marginBottom: 0 } }, '环境检查'),
          h('span', { style: { flex: 1 } }),
          h('button', { style: S.btn(envBusy), disabled: envBusy, onClick: checkEnv }, envBusy ? '检查中…' : '重新检查')),
        !env && h('div', { style: { fontSize: 12, color: V.sub } }, '正在检查 git / Python 3…'),
        env?.error && h('div', { style: { fontSize: 12, color: V.err, whiteSpace: 'pre-wrap' } }, `检查失败：${env.error}`),
        env?.tools && env.tools.map((t) => h('div', { key: t.id, style: { padding: '4px 0', fontSize: 12 } },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline' } },
            h('span', { style: { color: t.ok ? V.ok : V.warn, fontWeight: 600 } }, `${t.ok ? '✓' : '✗'} ${t.name}`),
            h('span', { style: { color: V.sub } }, t.ok ? (t.version || '可用') : t.purpose)),
          !t.ok && h('div', { style: { marginTop: 3, paddingLeft: 18, color: V.sub } },
            h('div', null, '安装：',
              h('code', { style: { fontSize: 11, padding: '1px 6px', borderRadius: 4, background: V.fieldBg } }, t.install.command)),
            h('a', { href: t.install.url, target: '_blank', rel: 'noreferrer', style: { color: V.brand, fontSize: 11 } }, '查看安装说明')))),
        env?.tools && !env.allOk && h('div', { style: { fontSize: 11, color: V.warn, marginTop: 4 } },
          '缺失项不会阻止创建，但用到对应功能时会失败；安装后点「重新检查」。'));

      return h('div', null,
        envCard,
        // ① 目录
        h('div', { style: S.section },
          h('div', { style: S.secTitle }, '① 工作区目录'),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('input', {
              style: { ...S.input, flex: 1 }, value: wsPath,
              placeholder: '本地目录绝对路径（须已存在）',
              onChange: (e) => setWsPath(e.target.value),
              onBlur: () => doInspect(wsPath),
            }),
            h('button', { style: S.btn(busy), disabled: busy, onClick: pick }, '浏览…')),
          h(InspectLine, { info: info?.inspect, registered: info?.registered }),
          info?.inspect?.hasKit && h('div', { style: { fontSize: 12, color: V.sub, marginTop: 4 } },
            '该目录已初始化，提交将按幂等重跑补齐（不会覆盖已有内容）。')),
        // ② 资产仓库
        h('div', { style: S.section },
          h('div', { style: S.secTitle }, '② 资产仓库（.harness）'),
          [['local', '本地模式', '不绑 git；需要团队共享时可稍后在会话中绑定'],
           ['init', '新建 git 仓库', '在 .harness 内 git init 并完成首次提交'],
           ['url', '绑定团队资产仓库', '克隆已有仓库；本地已有资产时可自动接管空远端']].map(([m, name, hint]) =>
            h('label', { key: m, style: { display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 6, cursor: 'pointer', fontSize: 12 } },
              h('input', { type: 'radio', name: 'hk-assets', checked: mode === m, onChange: () => setMode(m), style: { marginTop: 2 } }),
              h('span', null, h('b', null, name), h('span', { style: { color: V.sub } }, ` — ${hint}`)))),
          mode === 'url' && h('div', { style: { display: 'flex', gap: 8, marginTop: 4 } },
            h('input', { style: { ...S.input, flex: 2 }, value: assetUrl, placeholder: 'git 仓库地址（https / ssh）', onChange: (e) => setAssetUrl(e.target.value) }),
            h('input', { style: { ...S.input, flex: 1 }, value: assetBranch, placeholder: '分支（默认远端主分支）', onChange: (e) => setAssetBranch(e.target.value) }))),
        // ③ 子工程
        h('div', { style: S.section },
          h('div', { style: S.secTitle }, '③ 代码仓库（子工程，可稍后添加）'),
          sources.length === 0 && h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
            '暂不登记：初始化完成后可在「配置」页或会话 /hk-setup 中添加。'),
          sources.length > 0 && h('div', { style: { fontSize: 12, color: V.sub, marginBottom: 8 } },
            '名称默认取 git 仓名（身份键，任务跑起来后不可改，保持唯一可追溯）；角色是流程语义标签（模板选择/展示），每个仓库必选一个。'),
          sources.map((s, i) => h('div', { key: i, style: { borderTop: i ? `1px solid ${V.border}` : 'none', paddingTop: i ? 8 : 0, marginBottom: 8 } },
            h('div', { style: { display: 'flex', gap: 8, marginBottom: 6 } },
              h('input', {
                style: { ...S.input, flex: 1 }, value: s.url, placeholder: 'git 仓库地址',
                onChange: (e) => setSrc(i, { url: e.target.value }), onBlur: () => derive(i),
              }),
              h('button', { style: S.iconBtn, title: '移除', onClick: () => setSources((ss) => ss.filter((_, j) => j !== i)) }, '×')),
            h('div', { style: { display: 'flex', gap: 6 } },
              h('input', { style: { ...S.input, width: 110 }, value: s.name, placeholder: '名称', onChange: (e) => setSrc(i, { name: e.target.value }) }),
              h('input', { style: { ...S.input, flex: 1 }, value: s.path, placeholder: `路径（留空 = ${derivePathHint(s, sources)}）`, onChange: (e) => setSrc(i, { path: e.target.value }) }),
              h('select', { style: { ...S.select, borderColor: s.role.trim() ? undefined : V.warn }, value: s.role, onChange: (e) => setSrc(i, { role: e.target.value }) },
                h('option', { value: '' }, '请选择角色…'),
                ROLE_OPTIONS.map((r) => h('option', { key: r, value: r }, r))),
              h('input', {
                style: { ...S.input, width: 100, borderColor: s.url.trim() && !s.branch.trim() ? V.warn : undefined },
                value: s.branch, placeholder: '分支*', title: '必填，例如 dev',
                onChange: (e) => setSrc(i, { branch: e.target.value }),
              })))),
          sources.some((s) => s.url.trim() && !s.branch.trim()) && h('div', { style: { fontSize: 11, color: V.warn, marginTop: 4 } },
            '每个代码仓库都必须填写分支（如 dev）；分支为空时不会创建并克隆子工程。'),
          h('button', { style: S.btn(false), onClick: () => setSources((ss) => [...ss, { ...EMPTY_SOURCE }]) }, '＋ 添加仓库')),
        // 提交区
        err && h('div', { style: { fontSize: 12, color: V.err, marginBottom: 10, whiteSpace: 'pre-wrap' } }, err),
        h('div', { style: { display: 'flex', gap: 8 } },
          h('button', { style: S.btn(false), onClick: onBack }, '返回'),
          h('button', { style: S.btn(submitDisabled, true), disabled: submitDisabled, onClick: submit },
            busy ? '执行中…' : '创建并初始化')),
        busy && h('div', { style: { fontSize: 11, color: V.sub, marginTop: 6 } },
          progress
            ? `正在执行：${progress.stage}${progress.detail ? ` — ${progress.detail}` : ''}` +
              `（已耗时 ${Math.max(0, Math.round((Date.now() - (progress.startedAt || Date.now())) / 1000))}s${progress.stage === '克隆子工程' ? '，大仓库可能数分钟' : ''}；刷新页面不会中断，任务在后台继续）`
            : '正在执行（克隆大型仓库可能需要数分钟，请耐心等待，勿重复提交）…'));
    }

    // 打开已有工作区：必须含 .harness/kit.json，否则引导改走新建向导
    function OpenWorkspaceForm({ toast, busy, setBusy, pickDirectory, onDone, onFinish, onBack, onSwitchToNew }) {
      const [wsPath, setWsPath] = useState('');
      const [err, setErr] = useState(null);
      const [notHarness, setNotHarness] = useState(false);

      const pick = async () => {
        const p = await pickDirectory();
        if (p) { setWsPath(p); setErr(null); setNotHarness(false); }
      };
      const submit = async () => {
        setErr(null); setNotHarness(false); setBusy(true);
        try {
          const j = await fetch('/harness-kit/workspace/open', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: wsPath.trim() }),
          }).then((r) => r.json());
          if (!j.ok) {
            setErr(j.error || '打开失败');
            if (j.code === 'not-harness') setNotHarness(true);
            return;
          }
          toast(`已打开工作区：${j.workspace.title || j.workspace.id}`);
          onDone(j.workspace.id);
          onFinish();
        } catch (e) { setErr(String(e?.message || e)); }
        finally {
          if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
          setBusy(false);
        }
      };

      return h('div', null,
        h('div', { style: S.section },
          h('div', { style: S.secTitle }, '工作区目录'),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('input', {
              style: { ...S.input, flex: 1 }, value: wsPath,
              placeholder: '已初始化的 Harness 工作区目录',
              onChange: (e) => { setWsPath(e.target.value); setErr(null); setNotHarness(false); },
            }),
            h('button', { style: S.btn(busy), disabled: busy, onClick: pick }, '浏览…')),
          h('div', { style: { fontSize: 12, color: V.sub, marginTop: 6 } },
            '该目录必须包含 .harness/kit.json（由新建向导或 /hk-init 生成）。')),
        err && h('div', { style: { fontSize: 12, color: V.err, marginBottom: 10, whiteSpace: 'pre-wrap' } }, err),
        h('div', { style: { display: 'flex', gap: 8 } },
          h('button', { style: S.btn(false), onClick: onBack }, '返回'),
          notHarness && h('button', { style: S.btn(busy, true), disabled: busy, onClick: () => onSwitchToNew(wsPath.trim()) },
            '改为在此目录初始化 →'),
          h('button', { style: S.btn(busy || !wsPath.trim(), true), disabled: busy || !wsPath.trim(), onClick: submit },
            '打开工作区')));
    }

    // 配置视图内联：添加子工程（等价 /hk-setup --add）
    function AddSourceForm({ busy, onSubmit }) {
      const [open, setOpen] = useState(false);
      const [s, setS] = useState({ ...EMPTY_SOURCE });
      if (!open) return h('button', { style: S.btn(false), onClick: () => setOpen(true) }, '＋ 添加子工程');
      const set = (k) => (e) => setS({ ...s, [k]: e.target.value });
      return h('div', { style: { flex: '1 1 100%', marginTop: 8 } },
        h('div', { style: { display: 'flex', gap: 6, marginBottom: 6 } },
          h('input', { style: { ...S.input, flex: 1 }, value: s.url, placeholder: 'git 仓库地址', onChange: set('url') })),
        h('div', { style: { display: 'flex', gap: 6, marginBottom: 6 } },
          h('input', { style: { ...S.input, width: 100 }, value: s.name, placeholder: '名称', onChange: set('name') }),
          h('input', { style: { ...S.input, flex: 1 }, value: s.path, placeholder: `路径（留空 = ${derivePathHint(s)}）`, onChange: set('path') }),
          h('select', { style: { ...S.select, borderColor: s.role.trim() ? undefined : V.warn }, value: s.role, onChange: set('role') },
            h('option', { value: '' }, '角色（必选）'),
            ROLE_OPTIONS.map((r) => h('option', { key: r, value: r }, r))),
          h('input', { style: { ...S.input, width: 100, borderColor: s.url.trim() && !s.branch.trim() ? V.warn : undefined }, value: s.branch, placeholder: '分支*', title: '必填，例如 dev', onChange: set('branch') })),
        h('div', { style: { fontSize: 11, color: V.sub, marginBottom: 6 } },
          '名称默认取 git 仓名（任务跑起来后不可改）；角色和分支必填。'),
        h('div', { style: { display: 'flex', gap: 8 } },
          h('button', { style: S.btn(false), onClick: () => setOpen(false) }, '收起'),
          h('button', {
            style: S.btn(busy || !s.url.trim() || !s.role.trim() || !s.branch.trim(), true), disabled: busy || !s.url.trim() || !s.role.trim() || !s.branch.trim(),
            title: !s.role.trim() ? '请先选择角色' : (!s.branch.trim() ? '请填写分支（如 dev）' : undefined),
            onClick: () => {
              const spec = { url: s.url.trim() };
              for (const k of ['name', 'path', 'role', 'branch']) if (s[k].trim()) spec[k] = s[k].trim();
              onSubmit(spec);
              setS({ ...EMPTY_SOURCE });
              setOpen(false);
            },
          }, busy ? '登记中…' : '登记并克隆')));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // uiWorkspace 是界面服务，可能在插件 apply 时尚未就绪（冷启动/重载竞态）：
        // 必须在渲染时惰性解析，不能在这里一次性捕获——否则拿到 undefined 后
        // 「继续会话」等所有跳转会永久降级为「界面未提供工作区操作能力」报错（2026-11-17 事故）。
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'harness-kit', order: 20,
        }, Icon));
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'harness-kit-attention', order: 5,
        }, (props) => h(AttentionDock, { ...props, ctx })));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'harness-kit', id: 'harness-kit',
        }, (props) => h(Panel, { ...props, uiWorkspace: ctx.get('uiWorkspace') })));
      },
    };
  },
});
