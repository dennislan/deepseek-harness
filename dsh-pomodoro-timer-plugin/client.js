window.__ModuleLoader__.load({
  id: '@local/pomodoro-timer',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // Styled to sit in the composer dock row beside the 上下文 meter:
    // neutral ink, small ring, tabular time — clicking opens the settings popover above.
    const css = `
.pomo-docklet { display: inline-flex; align-items: center; flex: none; order: 2; }
.pomo-trigger {
  display: inline-flex; align-items: center; gap: 6px; flex: none;
  padding: 1px 8px; border: none; border-radius: var(--dsw-radius-sm);
  background: transparent; color: var(--dsw-alias-label-tertiary);
  font-family: inherit; font-size: var(--dsh-content-font-size-secondary, 13px);
  font-variant-numeric: tabular-nums; line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));
  white-space: nowrap; cursor: pointer;
}
.pomo-trigger:hover, .pomo-trigger[aria-expanded='true'] {
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary);
}
.pomo-ring { display: inline-block; }
.pomo-ring svg { display: block; }

.pomo-popover {
  position: fixed; z-index: 1100; width: 300px; border: 0; border-radius: var(--dsw-radius-lg);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-overlay));
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-prominent); padding: 16px;
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(20px));
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
}
.pomo-card-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
.pomo-title { font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.pomo-close { border: none; background: transparent; color: var(--dsw-alias-label-secondary);
  cursor: pointer; font-size: 16px; line-height: 1; padding: 2px 6px; border-radius: var(--dsw-radius-xs); }
.pomo-close:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }

.pomo-modes { display: flex; gap: 6px; margin-bottom: 14px; }
.pomo-mode { flex: 1; padding: 6px 0; border-radius: var(--dsw-radius-sm);
  border: 1px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-secondary); cursor: pointer; font-size: 12px; font-weight: 500; }
.pomo-mode:hover { background: var(--dsw-alias-interactive-bg-hover); }
.pomo-mode[aria-pressed='true'] {
  color: var(--dsw-alias-label-primary); border-color: var(--accent, var(--dsw-alias-brand-primary));
  background: var(--dsw-alias-interactive-bg-active);
}

.pomo-dial { display: grid; place-items: center; margin: 2px 0 14px; }
.pomo-time { font-size: 34px; font-weight: 500; font-variant-numeric: tabular-nums;
  letter-spacing: .5px; color: var(--dsw-alias-label-primary); line-height: 1.15; }
.pomo-phase { margin-top: 4px; font-size: 12px; color: var(--dsw-alias-label-secondary); }

.pomo-actions { display: flex; gap: 8px; }
.pomo-btn { flex: 1; height: 38px; border-radius: var(--dsw-radius-sm);
  border: 1px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-primary); cursor: pointer; font-size: 13px; font-weight: 500; }
.pomo-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.pomo-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
/* label-primary-foreground inverts with the fill, so the label never matches its background. */
.pomo-btn-primary {
  background: var(--accent, var(--dsw-alias-button-primary-fill));
  border-color: transparent; color: var(--dsw-alias-label-primary-foreground);
}
.pomo-btn-primary:hover { filter: brightness(1.06); background: var(--accent, var(--dsw-alias-button-primary-fill)); }

.pomo-disclose { display: flex; align-items: center; gap: 6px; width: 100%;
  margin-top: 12px; padding: 6px 0; border: none; border-top: 1px solid var(--dsw-alias-border-l1);
  background: transparent; color: var(--dsw-alias-label-secondary);
  cursor: pointer; font-size: 12px; font-weight: 500; }
.pomo-disclose:hover { color: var(--dsw-alias-label-primary); }
.pomo-caret { font-size: 9px; line-height: 1; }
.pomo-settings { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l1); }
.pomo-field { display: flex; align-items: center; justify-content: space-between; gap: 10px;
  margin-bottom: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.pomo-field input { width: 68px; padding: 4px 6px; border-radius: var(--dsw-radius-xs);
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary); font-size: 12px; text-align: right; }
.pomo-hint { margin-top: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); line-height: 1.4; }
`;

    const MODES = {
      focus: { label: '专注', color: 'var(--dsw-alias-brand-primary)' },
      short: { label: '小憩', color: 'var(--dsw-alias-state-success-primary)' },
      long: { label: '长休', color: 'var(--dsw-alias-state-idle-primary)' },
    };
    const clamp = (n) => Math.max(1, Math.min(120, n));

    const store = {
      state: {
        mode: 'focus',
        running: false,
        elapsed: 0,
        open: false,
        round: 0,
        durations: { focus: 25, short: 5, long: 15 },
      },
      listeners: new Set(),
      get: () => store.state,
      subscribe(cb) { store.listeners.add(cb); return () => store.listeners.delete(cb); },
      set(patch) { store.state = { ...store.state, ...patch }; store.listeners.forEach((cb) => cb()); },
    };

    const actions = {
      toggle: () => store.set({ running: !store.state.running }),
      reset: () => store.set({ running: false, elapsed: 0 }),
      switchMode: (mode) => store.set({ mode, running: false, elapsed: 0 }),
      setOpen: (open) => store.set({ open }),
      setDuration: (mode, raw) => {
        const n = parseInt(raw, 10);
        if (Number.isNaN(n)) return;
        const durations = { ...store.state.durations, [mode]: clamp(n) };
        const patch = { durations };
        if (!store.state.running && store.state.mode === mode) patch.elapsed = 0;
        store.set(patch);
      },
    };

    const useStore = () => React.useSyncExternalStore(store.subscribe, store.get);

    // Minutes only — the per-second figure used to jump every tick and broke focus.
    function fmt(sec) {
      return String(Math.ceil(sec / 60));
    }

    function MiniRing({ fraction, color }) {
      const radius = 5.5;
      const c = 2 * Math.PI * radius;
      const off = c * (1 - Math.max(0, Math.min(1, fraction)));
      return h('span', { className: 'pomo-ring' },
        h('svg', { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': true },
          h('circle', { cx: 7, cy: 7, r: radius, fill: 'none', stroke: 'var(--dsw-alias-border-l3)', strokeWidth: 2 }),
          h('circle', {
            cx: 7, cy: 7, r: radius, fill: 'none', stroke: color, strokeWidth: 2, strokeLinecap: 'round',
            strokeDasharray: c, strokeDashoffset: off, transform: 'rotate(-90 7 7)',
          }),
        ),
      );
    }

    // 用浏览器系统自带的 Web Audio 合成一段短促的双音提示，无需任何音频文件。
    function chime() {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        const ac = new AC();
        [880, 1174.66].forEach((freq, i) => {
          const osc = ac.createOscillator();
          const gain = ac.createGain();
          osc.frequency.value = freq;
          osc.connect(gain);
          gain.connect(ac.destination);
          const at = ac.currentTime + i * 0.18;
          gain.gain.setValueAtTime(0.25, at);
          gain.gain.exponentialRampToValueAtTime(0.001, at + 0.35);
          osc.start(at);
          osc.stop(at + 0.35);
        });
        setTimeout(() => { ac.close().catch(() => {}); }, 1200);
      } catch (error) {
        // 无音频设备或自动播放被拦截时静默跳过，计时流程不受影响。
      }
    }

    /** Drives the countdown; mounted once inside the always-present docklet entry. */
    function TimerEngine() {
      const { running } = useStore();
      React.useEffect(() => {
        if (!running) return undefined;
        const begin = () => {
          const { mode, elapsed, durations, round } = store.state;
          const total = durations[mode] * 60;
          const startTs = Date.now() - elapsed * 1000;
          let handle = null;
          const tick = () => {
            const sec = Math.floor((Date.now() - startTs) / 1000);
            if (sec >= total) {
              chime();
              const next = mode === 'focus' ? (round % 4 === 3 ? 'long' : 'short') : 'focus';
              store.set({
                mode: next,
                elapsed: 0,
                running: false,
                round: mode === 'focus' ? round + 1 : round,
              });
              return;
            }
            store.set({ elapsed: sec });
            handle = setTimeout(tick, 250);
          };
          handle = setTimeout(tick, 250);
          return () => { if (handle) clearTimeout(handle); };
        };
        return begin();
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [running]);
      return null;
    }

    /** Resident composer-dock indicator: a 上下文-style pill plus its popover. */
    function PomodoroDocklet() {
      const { mode, running, elapsed, durations, open, round } = useStore();
      const [settingsOpen, setSettingsOpen] = React.useState(false);
      const [anchor, setAnchor] = React.useState(null);
      const pillRef = React.useRef(null);

      const total = durations[mode] * 60;
      const remaining = Math.max(0, total - elapsed);
      const fraction = total > 0 ? remaining / total : 0;
      const accent = MODES[mode].color;
      const label = running ? fmt(remaining) : fmt(total);
      const nextLabel = mode === 'focus' ? (round % 4 === 3 ? '长休' : '小憩') : '专注';

      const close = React.useCallback(() => store.set({ open: false }), []);
      React.useEffect(() => {
        if (!open) return undefined;
        const onDocPointer = (e) => {
          if (pillRef.current && pillRef.current.contains(e.target)) return;
          if (anchor && anchor.contains(e.target)) return;
          close();
        };
        const onKey = (e) => { if (e.key === 'Escape') close(); };
        document.addEventListener('pointerdown', onDocPointer);
        document.addEventListener('keydown', onKey);
        return () => {
          document.removeEventListener('pointerdown', onDocPointer);
          document.removeEventListener('keydown', onKey);
        };
      }, [open, anchor, close]);

      const toggle = () => {
        if (!store.state.open) {
          const rect = pillRef.current?.getBoundingClientRect();
          setAnchor(rect
            ? { position: 'fixed', right: window.innerWidth - rect.right, bottom: window.innerHeight - rect.top + 8, zIndex: 1100 }
            : { position: 'fixed', right: 16, bottom: 80, zIndex: 1100 });
        }
        store.set({ open: !store.state.open });
      };

      const popover = open ? h('div', {
        className: 'pomo-popover', style: anchor ?? undefined, role: 'dialog', 'aria-label': '番茄钟',
      },
        h('div', { className: 'pomo-card-head' },
          h('span', { className: 'pomo-title' }, '番茄钟'),
          h('button', { type: 'button', className: 'pomo-close', 'aria-label': '关闭', onClick: close }, '×'),
        ),
        h('div', { className: 'pomo-modes' },
          Object.keys(MODES).map((m) =>
            h('button', {
              key: m, type: 'button', className: 'pomo-mode', 'aria-pressed': String(mode === m),
              onClick: () => actions.switchMode(m),
            }, MODES[m].label)),
        ),
        h('div', { className: 'pomo-dial' },
          h('div', null,
            h('div', { className: 'pomo-time' }, fmt(remaining)),
            h('div', { className: 'pomo-phase' }, MODES[mode].label),
          ),
        ),
        h('div', { className: 'pomo-actions' },
          h('button', {
            type: 'button',
            className: 'pomo-btn' + (running ? '' : ' pomo-btn-primary'),
            onClick: actions.toggle,
          }, running ? '暂停' : '开始'),
          h('button', { type: 'button', className: 'pomo-btn', onClick: actions.reset }, '重置'),
        ),
        h('button', {
          type: 'button', className: 'pomo-disclose', 'aria-expanded': String(settingsOpen),
          onClick: () => setSettingsOpen(!settingsOpen),
        },
          h('span', { className: 'pomo-caret', 'aria-hidden': 'true' }, settingsOpen ? '▾' : '▸'),
          '时长设置',
        ),
        settingsOpen ? h('div', { className: 'pomo-settings' },
          ['focus', 'short', 'long'].map((m) =>
            h('div', { key: m, className: 'pomo-field' },
              h('label', { htmlFor: `pomo-${m}` }, `${MODES[m].label}（分钟）`),
              h('input', {
                id: `pomo-${m}`, type: 'number', min: 1, max: 120, value: durations[m],
                onChange: (e) => actions.setDuration(m, e.target.value),
              }),
            )),
          h('div', { className: 'pomo-hint' }, `完成后自动切换到${nextLabel}；每 4 轮专注进入长休。`),
        ) : null,
      ) : null;

      return h(React.Fragment, null,
        h(TimerEngine),
        h('span', { className: 'pomo-docklet', style: { '--accent': accent } },
          h('button', {
            type: 'button', ref: pillRef, className: 'pomo-trigger', 'aria-label': '番茄钟',
            'aria-expanded': String(open), onClick: toggle,
          },
            h(MiniRing, { fraction, color: running ? accent : 'var(--dsw-alias-label-tertiary)' }),
            h('span', null, label),
          ),
        ),
        popover,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const el = document.createElement('style');
          el.setAttribute('data-plugin', '@local/pomodoro-timer');
          el.textContent = css;
          document.head.appendChild(el);
          return () => { el.remove(); };
        });

        // Renders in the composer dock row, beside (and ordered after) the 上下文 meter.
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'pomodoro-docklet', order: 60 },
          PomodoroDocklet,
        ));
      },
    };
  },
});
