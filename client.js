/**
 * baifanyu-ofm — 浏览器半身（反代壳设置页）。
 *
 * 向 Web shell 贡献一个设置分区（settings.section id `baifanyu-ofm`）：
 * 卡片式反代管理页，结构对照 OFM 设置页：品牌栏 + 页签导航 + 分区卡片。
 * 数据读写全部走同源 /api/baifanyu-ofm/*（Host 半身 proxy-page-api.js 提供）。
 *
 * 手写 ModuleLoader bundle：无构建步骤；颜色全部来自主题变量，随明暗切换。
 */
window.__ModuleLoader__.load({
  id: 'baifanyu-ofm',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { createElement: h, Fragment, useState, useEffect, useCallback } = React

    const API = '/api/baifanyu-ofm'
    const inject = ['slots']

    // ── 基础样式：全部走宿主主题变量，不自带配色 ─────────────────────────────
    const CSS = `
.bfy-root{display:grid;gap:14px;max-width:980px;margin:0 auto;padding:16px 4px 32px}
.bfy-hero{display:flex;align-items:center;gap:12px;padding:14px 18px;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-layer-2)}
.bfy-logo{width:38px;height:38px;border-radius:10px;display:grid;place-items:center;font-weight:700;font-size:15px;background:var(--dsw-alias-accent-bg,#4b6fff);color:#fff;flex:none}
.bfy-hero h2{margin:0;font-size:16px;font-weight:700}
.bfy-hero .bfy-sub{font-size:12px;color:var(--dsw-alias-label-secondary)}
.bfy-hero .bfy-spacer{flex:1}
.bfy-dot{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2)}
.bfy-dot::before{content:'';width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-secondary)}
.bfy-dot[data-ok="1"]::before{background:#2fbf71}
.bfy-dot[data-ok="0"]::before{background:#e5484d}
.bfy-nav{display:flex;flex-wrap:wrap;gap:6px;padding:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-2);position:sticky;top:0;z-index:5}
.bfy-nav button{border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;padding:7px 14px;border-radius:10px;cursor:pointer}
.bfy-nav button:hover{color:var(--dsw-alias-label-primary)}
.bfy-nav button[data-active="1"]{background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);font-weight:650;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2)}
.bfy-nav .bfy-count{font-size:11px;opacity:.75;margin-left:4px}
.bfy-panel{padding:16px;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-layer-2);display:grid;gap:12px}
.bfy-paneltitle{font-size:12px;font-weight:680;letter-spacing:.2px;color:var(--dsw-alias-label-secondary);display:flex;align-items:center;gap:8px}
.bfy-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}
.bfy-kpi{padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2)}
.bfy-kpi .bfy-kv{font-size:11px;color:var(--dsw-alias-label-secondary)}
.bfy-kpi .bfy-knum{font-size:20px;font-weight:700;margin-top:2px}
.bfy-kpi .bfy-knum[data-warn="1"]{color:#e5484d}
.bfy-lane{display:flex;align-items:center;gap:10px;padding:9px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;font-size:13px;font-family:ui-monospace,Consolas,monospace}
.bfy-lane .bfy-laneidx{width:26px;height:26px;flex:none;display:grid;place-items:center;border-radius:8px;background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));font-size:11px;font-family:inherit}
.bfy-lane .bfy-lanename{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bfy-chip{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-family:inherit}
.bfy-grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px}
.bfy-field{display:grid;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.bfy-field input{font:inherit;font-size:13px;color:var(--dsw-alias-label-primary);padding:8px 10px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2))}
.bfy-field input:focus{outline:1px solid var(--dsw-alias-accent-bg,#4b6fff)}
.bfy-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.bfy-btn{font:inherit;font-size:13px;padding:7px 14px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);cursor:pointer}
.bfy-btn:hover{border-color:var(--dsw-alias-label-secondary)}
.bfy-btn[data-primary="1"]{background:var(--dsw-alias-accent-bg,#4b6fff);border-color:transparent;color:#fff}
.bfy-btn[data-danger="1"]{color:#e5484d}
.bfy-btn:disabled{opacity:.5;cursor:default}
.bfy-fp{font-family:ui-monospace,Consolas,monospace;font-size:13px;padding:8px 10px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;user-select:all}
.bfy-note{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.6}
.bfy-alert{padding:10px 12px;border-radius:10px;font-size:13px;border:1px solid var(--dsw-alias-border-l2)}
.bfy-alert[data-kind="error"]{border-color:#e5484d;color:#e5484d}
.bfy-alert[data-kind="ok"]{border-color:#2fbf71;color:#2fbf71}
.bfy-cand{display:flex;flex-wrap:wrap;gap:6px}
.bfy-cand button{font:inherit;font-size:12px;font-family:ui-monospace,Consolas,monospace;padding:4px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer}
.bfy-cand button:hover{border-color:var(--dsw-alias-accent-bg,#4b6fff)}
.bfy-table{display:grid;gap:6px}
.bfy-row{display:flex;align-items:center;gap:8px;font-size:13px}
.bfy-row .bfy-alias{font-family:ui-monospace,Consolas,monospace;min-width:120px}
.bfy-row input{font:inherit;font-size:12px;font-family:ui-monospace,Consolas,monospace;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);flex:1;min-width:0}
.bfy-code{font-family:ui-monospace,Consolas,monospace;font-size:12px;background:var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-layer-2));border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:10px 12px;overflow-x:auto;white-space:pre;user-select:all}
.bfy-skeleton{height:120px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2);background:linear-gradient(90deg,transparent,color-mix(in srgb,var(--dsw-alias-label-secondary) 8%,transparent),transparent);background-size:200% 100%;animation:bfy-pulse 1.4s infinite}
@keyframes bfy-pulse{from{background-position:200% 0}to{background-position:-200% 0}}
@media (prefers-reduced-motion: reduce){.bfy-skeleton{animation:none}}
.bfy-root[data-effects="on"] .bfy-hero,.bfy-root[data-effects="on"] .bfy-panel{box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-accent-bg,#4b6fff) 6%,transparent)}
`

    const ROUTER_CSS = "\n/* Reference: channel Router, one column; 558px reference canvas + 14px padding. */\n.bfy-router{display:grid;gap:10px;color:var(--dsw-alias-label-primary,#f1f1f3)}\n.bfy-r-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:4px 0 6px}\n.bfy-r-heading h2{font-size:20px;line-height:1.3;margin:0;font-weight:750}.bfy-r-heading p{margin:4px 0 0;font-size:13px;color:var(--dsw-alias-label-secondary,#bbb)}\n.bfy-r-heading-counts{display:flex;gap:6px}.bfy-r-state{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border:1px solid var(--dsw-alias-border-l2,#38383b);border-radius:12px;font-size:11px;white-space:nowrap;color:var(--dsw-alias-label-secondary,#bbb)}\n.bfy-r-state:before{content:'';width:6px;height:6px;border-radius:50%;background:#9b9b9f}.bfy-r-state[data-connected=\"1\"]:before{background:#31c774}\n.bfy-r-auto{display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding:0 0 19px;border-bottom:1px solid var(--dsw-alias-border-l2,#444);font-size:12px}.bfy-r-auto label{display:flex;align-items:center;gap:8px}.bfy-r-auto input{appearance:none;width:35px;height:20px;background:#58585e;border-radius:7px;position:relative;cursor:pointer;margin:0}.bfy-r-auto input:checked{background:#7ca6fb}.bfy-r-auto input:after{content:'';position:absolute;left:3px;top:3px;height:14px;width:14px;background:white;border-radius:4px}.bfy-r-auto input:checked:after{left:18px}\n.bfy-r-filters{display:grid;grid-template-columns:2fr 1fr;gap:10px;margin-top:12px}.bfy-r-filters label{display:grid;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary,#bbb)}.bfy-r-filters input,.bfy-r-filters select{box-sizing:border-box;width:100%;min-width:0;padding:7px 10px;border:1px solid var(--dsw-alias-border-l2,#414145);border-radius:7px;background:var(--dsw-alias-bg-layer-2,#242426);color:var(--dsw-alias-label-primary,#eee);font:inherit;font-size:12px}.bfy-r-result{margin:8px 0 10px;font-size:11px;color:var(--dsw-alias-label-secondary,#bbb)}\n.bfy-r-card{padding:20px 14px 14px;border:1px solid color-mix(in srgb,var(--channel-color) 42%,var(--dsw-alias-border-l2,#444));border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,#242426) 86%,#000);min-width:0}.bfy-r-identity{display:flex;align-items:center;gap:10px}.bfy-r-icon{width:34px;height:34px;object-fit:contain;border-radius:5px;flex:none}.bfy-r-letter{display:grid;place-items:center;background:var(--channel-color);color:white;font-size:16px;font-weight:800}.bfy-r-name{display:grid;gap:4px;flex:1}.bfy-r-name strong{font-size:14px;font-weight:750}.bfy-r-name>span{font-size:11px;color:var(--dsw-alias-label-secondary,#bbb)}.bfy-r-description{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary,#bbb);margin:24px 0 22px}.bfy-r-metrics{display:flex;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary,#bbb);font-variant-numeric:tabular-nums}.bfy-r-metrics b{color:var(--dsw-alias-label-primary,#eee);font-weight:650}.bfy-r-metrics .bfy-r-credit{color:#33d47b}\n.bfy-r-summary{display:flex;align-items:center;justify-content:space-between;cursor:pointer;padding:16px 0 0;list-style:none;min-height:20px}.bfy-r-summary::-webkit-details-marker{display:none}.bfy-r-summary code{font-size:10px;color:var(--dsw-alias-label-secondary,#bbb)}.bfy-r-expand{font-size:12px;padding:6px 12px;border:1px solid var(--dsw-alias-border-l2,#38383b);border-radius:6px}.bfy-r-disclosure[open] .bfy-r-arrow{display:inline-block;transform:rotate(180deg)}.bfy-r-disclosure[open] .bfy-r-summary{padding-bottom:16px;border-bottom:1px solid var(--dsw-alias-border-l2,#333)}\n.bfy-r-tools{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:12px 0 8px}.bfy-r-action,.bfy-r-login button{font:inherit;font-size:12px;line-height:1.3;padding:6px 10px;border:1px solid var(--dsw-alias-border-l2,#3b3b3e);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#ddd);cursor:pointer;white-space:nowrap}.bfy-r-action:hover{background:var(--dsw-alias-bg-layer-3,#303034)}.bfy-r-action:disabled,.bfy-r-primary:disabled{opacity:.45;cursor:default}.bfy-r-connect{display:flex;justify-content:flex-end;margin-top:-26px;pointer-events:none}.bfy-r-primary{pointer-events:auto;border:0;border-radius:6px;background:#7da5f6;color:#fff;font-size:12px;font-weight:650;padding:9px 15px;cursor:pointer}.bfy-r-section{border-top:1px solid var(--dsw-alias-border-l2,#333);margin-top:4px;padding-top:10px;font-size:12px}.bfy-r-section>summary{cursor:pointer;color:var(--dsw-alias-label-secondary,#bbb);padding:2px 0 8px}\n.bfy-r-account{display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,#3c3c40);border-radius:7px;margin-top:6px;font-size:11px}.bfy-r-account>strong{font-size:12px;max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bfy-r-account-meta{color:var(--dsw-alias-label-secondary,#bbb)}.bfy-r-badge{color:#33cf78;border:1px solid #277847;background:#22bb5510;padding:3px 7px;border-radius:8px;white-space:nowrap}.bfy-r-badge[data-error=\"1\"]{color:#b9b9bf;border-color:#555;background:none}.bfy-r-row-actions{margin-left:auto;display:flex;gap:4px}.bfy-r-row-actions .bfy-r-action{font-size:11px;padding:4px 8px}.bfy-r-models{max-height:260px;overflow:auto;scrollbar-width:thin}.bfy-r-model{display:flex;align-items:center;gap:10px;min-height:40px;font-size:11px}.bfy-r-model>span:first-child{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bfy-r-model[data-disabled=\"1\"]>span:first-child{color:var(--dsw-alias-label-tertiary,#888)}.bfy-r-advanced{font-size:12px;color:var(--dsw-alias-label-secondary);padding:14px 0}.bfy-r-advanced>summary{cursor:pointer}.bfy-r-login{display:flex;gap:12px;flex-wrap:wrap;padding:12px;border:1px solid #7ca6fb;border-radius:7px;font-size:12px}.bfy-r-login a{color:#8cb2ff}\n.bfy-root :focus-visible{outline:2px solid #8eafff;outline-offset:3px}.bfy-root{max-width:800px;padding:16px 14px 32px}.bfy-hero{border:0;padding:4px 0 12px;background:none}.bfy-hero .bfy-logo{display:none}\n@media(max-width:480px){.bfy-r-filters{grid-template-columns:1fr}.bfy-r-heading{align-items:flex-start}.bfy-r-heading-counts{flex-wrap:wrap;justify-content:flex-end}.bfy-r-row-actions{width:100%;justify-content:flex-end}.bfy-r-account>strong{max-width:140px}.bfy-r-card{padding:18px 13px 13px}.bfy-nav button{padding:7px 10px}}\n"

    const ROUTING_CSS = "\n.bfy-routing{display:grid;gap:14px;color:var(--dsw-alias-label-primary,#eee)}.bfy-routing-hero{border:1px solid var(--dsw-alias-border-l2,#414145);border-radius:18px;padding:24px;background:var(--dsw-alias-bg-layer-2,#29292d)}.bfy-routing-hero h2{font-size:24px;line-height:1.25;margin:0 0 8px}.bfy-routing-hero p{font-size:13px;line-height:1.6;margin:0}.bfy-routing-count{text-align:right;margin-top:14px}.bfy-routing-heading{display:flex;align-items:center;justify-content:space-between;gap:18px;padding:6px 0 10px;border-bottom:1px solid var(--dsw-alias-border-l2,#3b3b3d);font-size:13px}.bfy-routing-heading .bfy-note{max-width:80%;font-size:11px}.bfy-chain-editor{padding:16px;border:1px solid var(--dsw-alias-border-l2,#424247);border-radius:12px;display:grid;gap:12px;min-width:0}.bfy-chain-fields{display:grid;grid-template-columns:minmax(0,2.3fr) minmax(110px,1fr) auto;gap:10px;align-items:end}.bfy-chain-fields label{display:grid;gap:5px;font-size:11px;color:var(--dsw-alias-label-secondary,#bbb)}.bfy-chain-fields input:not([type=checkbox]),.bfy-chain-fields select,.bfy-chain-picker>input{width:100%;min-width:0;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2,#424247);border-radius:7px;padding:8px;background:var(--dsw-alias-bg-layer-2,#242426);color:var(--dsw-alias-label-primary,#eee);font:inherit;font-size:12px}.bfy-chain-fields .bfy-chain-switch{display:flex;align-items:center;gap:8px;white-space:nowrap;padding-bottom:8px;font-size:13px;color:var(--dsw-alias-label-primary,#eee)}.bfy-chain-switch input{appearance:none;width:35px;height:20px;background:#55555d;border-radius:7px;position:relative;margin:0;cursor:pointer}.bfy-chain-switch input:checked{background:#7ca6fb}.bfy-chain-switch input:after{content:'';position:absolute;top:3px;left:3px;background:white;border-radius:4px;width:14px;height:14px}.bfy-chain-switch input:checked:after{left:18px}.bfy-chain-members-label{display:flex;justify-content:space-between;font-size:12px;color:var(--dsw-alias-label-secondary,#bbb)}.bfy-chain-members{display:grid;gap:6px}.bfy-chain-member{display:flex;align-items:center;gap:8px;background:var(--dsw-alias-bg-layer-2,#242426);border:1px solid var(--dsw-alias-border-l2,#333);border-radius:8px;padding:8px;min-width:0}.bfy-chain-model{font-family:ui-monospace,Consolas,monospace;font-size:10px;flex:1;min-width:80px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bfy-chain-caps{display:inline-flex;gap:4px;flex-wrap:wrap;align-items:center}.bfy-chain-caps .bfy-chip{font-size:10px;padding:2px 6px;white-space:nowrap}.bfy-chain-member>.bfy-chain-caps .bfy-chip:nth-child(n+2){display:none}.bfy-chain-moves{display:flex;gap:5px;margin-left:auto}.bfy-chain-moves button{font:inherit;font-size:11px;padding:4px 7px;border:1px solid var(--dsw-alias-border-l2,#444);border-radius:5px;background:var(--dsw-alias-bg-layer-3,#303035);color:var(--dsw-alias-label-primary,#eee);cursor:pointer;white-space:nowrap}.bfy-chain-moves button:disabled{opacity:.35;cursor:default}.bfy-chain-intersection{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary,#bbb);flex-wrap:wrap}.bfy-chain-editor>.bfy-r-action{justify-self:start}.bfy-chain-picker{display:grid;gap:8px;padding:12px;border:1px solid var(--dsw-alias-border-l2,#444);border-radius:8px}.bfy-chain-picker>div{max-height:220px;overflow:auto;scrollbar-width:thin;display:grid;gap:4px}.bfy-chain-picker button{display:flex;justify-content:space-between;gap:10px;padding:9px;border:1px solid var(--dsw-alias-border-l2,#444);background:transparent;border-radius:6px;color:inherit;text-align:left;cursor:pointer;font-size:12px}.bfy-chain-picker button:disabled{opacity:.4}.bfy-chain-picker code{color:var(--dsw-alias-label-secondary,#aaa);font-size:10px}.bfy-chain-new{justify-self:start}.bfy-chain-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}.bfy-chain-card{border:1px solid var(--dsw-alias-border-l2,#444);border-radius:14px;padding:14px;display:grid;gap:13px;background:var(--dsw-alias-bg-layer-2,#29292c);min-width:0;align-content:start}.bfy-chain-cardtitle{display:flex;align-items:center;gap:8px;font-size:13px}.bfy-chain-id{display:flex;flex-wrap:wrap;gap:8px;font-size:11px}.bfy-chain-id code{word-break:break-all;user-select:all;font-size:10px}.bfy-chain-resolved{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.bfy-chain-resolved .bfy-chip{font-size:10px}.bfy-chain-card p{margin:0}.bfy-chain-card .bfy-note{overflow-wrap:anywhere}.bfy-chain-editor .bfy-r-advanced{padding:4px 0}.bfy-chain-editor .bfy-r-advanced>.bfy-chain-fields{grid-template-columns:1fr 1fr;margin-top:10px}@media(max-width:480px){.bfy-chain-fields{grid-template-columns:minmax(0,1fr) minmax(110px,1fr)}.bfy-chain-fields .bfy-chain-switch{grid-column:1/-1;padding-top:4px}.bfy-routing-hero{padding:20px}.bfy-routing-heading{align-items:flex-start}.bfy-chain-member{flex-wrap:wrap}.bfy-chain-member>.bfy-chain-caps{display:none}.bfy-chain-moves{flex:none}.bfy-chain-cards{grid-template-columns:1fr}}\n"

    const Panel = (props, ...children) => h('div', { className: 'bfy-panel', ...(props?.style ? { style: props.style } : {}) },
      props?.title ? h('div', { className: 'bfy-paneltitle' }, props.title, props?.hint ? h('span', { className: 'bfy-note' }, ` · ${props.hint}`) : null) : null,
      ...children)

    // ── API 助手：8 秒兜底超时，慢端点显式放宽 ────────────────────────────────
    async function api(path, options) {
      const { timeout = 8000, ...fetchOptions } = options ?? {}
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeout)
      try {
        const response = await fetch(`${API}${path}`, { ...fetchOptions, redirect: 'error', signal: ctrl.signal })
        const text = await response.text()
        let payload
        try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = { error: 'bad-json' } }
        if (!response.ok) throw Object.assign(new Error(payload?.message ?? payload?.error ?? `HTTP ${response.status}`), { status: response.status, payload })
        return payload
      } finally { clearTimeout(timer) }
    }

    // ── 数据 hooks ────────────────────────────────────────────────────────────
    function useStatus() {
      const [state, setState] = useState(undefined)
      const [error, setError] = useState('')
      const refresh = useCallback(async () => {
        try {
          const payload = await api('/status', { timeout: 12000 })
          setState(payload)
          setError('')
        } catch (e) { setError(e?.message ?? String(e)) }
      }, [])
      useEffect(() => { void refresh() }, [refresh])
      return { state, error, refresh }
    }

    // ── 页签：反代状态 / 车道白名单 / 密钥 / 接入 ─────────────────────────────
    function StatusTab({ status, refresh }) {
      const config = status?.config
      const discovery = status?.upstreamDiscovery
      const lanes = config?.lanes ?? []
      const upstreamOk = discovery?.available === true
      return [
        h('div', { className: 'bfy-kpis', key: 'kpis' },
          h('div', { className: 'bfy-kpi' }, h('div', { className: 'bfy-kv' }, '上游网关'),
            h('div', { className: 'bfy-knum', 'data-warn': upstreamOk ? '0' : '1', title: config?.upstream }, upstreamOk ? '可达' : '不可达')),
          h('div', { className: 'bfy-kpi' }, h('div', { className: 'bfy-kv' }, '白名单车道'),
            h('div', { className: 'bfy-knum' }, String(lanes.length))),
          h('div', { className: 'bfy-kpi' }, h('div', { className: 'bfy-kv' }, '上游候选模型'),
            h('div', { className: 'bfy-knum' }, discovery?.available ? String(discovery.candidates.length) : '—')),
          h('div', { className: 'bfy-kpi' }, h('div', { className: 'bfy-kv' }, '反代 Key'),
            h('div', { className: 'bfy-knum', 'data-warn': status?.key?.exists ? '0' : '1' }, status?.key?.exists ? '已生成' : '未生成'))),
        Panel({ title: '车道白名单', hint: '入口只放行这些 provider/model' },
          lanes.length === 0
            ? h('div', { className: 'bfy-note' }, '还没有车道。到「车道」页签添加，或点击下方从上游候选一键加入。')
            : h('div', { className: 'bfy-table' }, lanes.map((lane, i) => h('div', { className: 'bfy-lane', key: lane },
              h('span', { className: 'bfy-laneidx' }, String(i + 1).padStart(2, '0')),
              h('span', { className: 'bfy-lanename' }, lane),
              h('span', { className: 'bfy-chip' }, 'allow')))),
          discovery?.available && h('div', { key: 'cands' },
            h('div', { className: 'bfy-paneltitle', style: { marginTop: '4px' } }, '上游候选（点击加入白名单）'),
            h('div', { className: 'bfy-cand' }, discovery.candidates.slice(0, 24).map(id =>
              h('button', { key: id, onClick: () => void (async () => {
                if (lanes.includes(id)) return
                await api('/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lanes: [...lanes, id] }) })
                await refresh()
              })() }, id))))),
        Panel({ title: '上游发现', hint: 'GET 上游 /v1/models 的实测结果' },
          h('div', { className: 'bfy-note' },
            upstreamOk
              ? `上游 ${config?.upstream} 可达，清单 ${discovery.candidates.length} 个模型。`
              : `账号目录暂不可用：${discovery?.reason || '请检查账号连接并刷新'}。`))
      ]
    }

    function LanesTab({ status, refresh, notify }) {
      const config = status?.config ?? {}
      const [draft, setDraft] = useState(null)
      useEffect(() => { if (status && draft === null) setDraft({ ...config, lanesText: (config.lanes ?? []).join('\n'), aliasPairs: Object.entries(config.aliases ?? {}) }) }, [status])
      if (!draft) return h('div', { className: 'bfy-skeleton' })
      const save = async patch => {
        try {
          await api('/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })
          notify('已保存到 proxy.config.json；serve 进程下次启动生效。', 'ok')
          setDraft(null)
          await refresh()
        } catch (e) { notify(e?.message ?? '保存失败', 'error') }
      }
      return [
        Panel({ title: '上游网关', hint: '反代的唯一出口' },
          h('div', { className: 'bfy-grid2' },
            h('label', { className: 'bfy-field' }, '上游 Base URL',
              h('input', { value: draft.upstream, onChange: e => setDraft({ ...draft, upstream: e.target.value }) })),
            h('label', { className: 'bfy-field' }, '上游 Key 环境变量名',
              h('input', { value: draft.upstreamKeyEnv, onChange: e => setDraft({ ...draft, upstreamKeyEnv: e.target.value }) })),
            h('label', { className: 'bfy-field' }, '反代监听端口（serve 用）',
              h('input', { value: String(draft.port ?? ''), onChange: e => setDraft({ ...draft, port: e.target.value }) })),
            h('label', { className: 'bfy-field' }, '监听地址（仅回环）',
              h('input', { value: draft.host, onChange: e => setDraft({ ...draft, host: e.target.value }) })),
          ),
          h('div', { className: 'bfy-note' }, '上游 Key 本体经环境变量注入（默认 BFY_UPSTREAM_KEY），不出现在页面或配置文件。')),
        Panel({ title: '车道白名单', hint: '每行一条 provider/model' },
          h('textarea', {
            className: 'bfy-code', rows: Math.max(3, draft.lanesText.split('\n').length),
            style: { width: '100%', resize: 'vertical' },
            value: draft.lanesText,
            onChange: e => setDraft({ ...draft, lanesText: e.target.value }),
          }),
          h('div', { className: 'bfy-actions' },
            h('button', { className: 'bfy-btn', 'data-primary': '1', onClick: () => void save({ lanes: draft.lanesText.split('\n').map(x => x.trim()).filter(Boolean) }) }, '保存车道'),
            h('button', { className: 'bfy-btn', onClick: () => setDraft({ ...draft, lanesText: (status?.upstreamDiscovery?.candidates ?? []).join('\n') }) }, '从上游候选填充'))),
        Panel({ title: '别名映射', hint: '本地名 = 上游 id；白名单仍按上游 id 校验' },
          draft.aliasPairs.map((pair, i) => h('div', { className: 'bfy-row', key: i },
            h('span', { className: 'bfy-alias' }, String(pair[0])),
            h('span', null, '='),
            h('input', { value: String(pair[1]), onChange: e => { const next = [...draft.aliasPairs]; next[i] = [pair[0], e.target.value]; setDraft({ ...draft, aliasPairs: next }) } }),
            h('button', { className: 'bfy-btn', 'data-danger': '1', onClick: () => setDraft({ ...draft, aliasPairs: draft.aliasPairs.filter((_, j) => j !== i) }) }, '删'))),
          h('div', { className: 'bfy-actions' },
            h('button', { className: 'bfy-btn', onClick: () => { const name = window.prompt('别名（本地名）'); if (name) setDraft({ ...draft, aliasPairs: [...draft.aliasPairs, [name, '']] }) } }, '添加别名'),
            h('button', { className: 'bfy-btn', 'data-primary': '1', disabled: draft.aliasPairs.length === 0, onClick: () => void save({ aliases: draft.aliasPairs.map(p => `${p[0]}=${p[1]}`) }) }, '保存别名')))
      ]
    }

    function KeyTab({ status, refresh, notify }) {
      const key = status?.key ?? {}
      const [busy, setBusy] = useState(false)
      const act = async route => {
        setBusy(true)
        try {
          const result = await api(route, { method: 'POST' })
          const suffix = result.appliedToRunningGateway === false && route.includes('rotate')
            ? '（当前没有运行中的反代进程，下次 serve 生效）'
            : ''
          notify(route.includes('rotate') ? `已轮换：${result.fingerprint}${suffix}` : `已生成：${result.fingerprint}${suffix}`, 'ok')
          await refresh()
        } catch (e) { notify(e?.message ?? '操作失败', 'error') }
        finally { setBusy(false) }
      }
      // 明文 Key 走专用动作取一次，直接放进剪贴板；不缓存、不落页面状态。
      const copyKey = async () => {
        setBusy(true)
        try {
          const result = await api('/key/reveal', { method: 'POST' })
          await navigator.clipboard.writeText(result.key)
          notify('访问 Key 已复制到剪贴板', 'ok')
        } catch (e) { notify(`复制失败：${e?.message ?? e}（可改用下方手动复制）`, 'error') }
        finally { setBusy(false) }
      }
      return [
        Panel({ title: '反代 API Key', hint: '外部软件调用时携带的 Key' },
          key.exists
            ? h('div', { className: 'bfy-fp' }, `已生成 · 指纹 …${key.fingerprint?.slice(1) ?? ''}`)
            : h('div', { className: 'bfy-note' }, '尚未生成。生成后写入 proxy.key.json（0600），页面与普通接口只显示指纹。'),
          h('div', { className: 'bfy-actions' },
            !key.exists && h('button', { className: 'bfy-btn', 'data-primary': '1', disabled: busy, onClick: () => void act('/key/generate') }, '生成 Key'),
            key.exists && h('button', { className: 'bfy-btn', 'data-primary': '1', disabled: busy, onClick: () => void copyKey() }, '复制访问 Key'),
            key.exists && h('button', { className: 'bfy-btn', 'data-danger': '1', disabled: busy, onClick: () => void act('/key/rotate') }, '轮换 Key')),
          h('div', { className: 'bfy-note' },
            '轮换会把新 Key 推给正在运行的反代进程，旧 Key 立即失效；若当前没有运行中的进程，会在下次启动时生效（页面会如实提示）。')),
      ]
    }


    function ConnectTab({ status, notify = () => {} }) {
      const [gateway, setGateway] = useState(undefined)
      const [busy, setBusy] = useState(false)
      const refresh = useCallback(async () => { try { setGateway(await api('/gateway')) } catch (e) { notify(e.message, 'error') } }, [])
      useEffect(() => { void refresh() }, [refresh])
      const control = async name => {
        setBusy(true)
        try { setGateway(await api('/gateway/' + name, { method: 'POST', timeout: 20000 })); notify(name === 'start' ? '账号反代已开启' : '账号反代已停用', 'ok') }
        catch (e) { notify(e.message, 'error') }
        finally { setBusy(false) }
      }
      const running = gateway?.running === true
      const base = running ? 'http://' + gateway.host + ':' + gateway.port + '/v1' : ''
      const models = gateway?.models ?? []
      const model = models[0] ?? String(status?.config?.lanes?.find(id => !id.includes('our-free-model/')) ?? '').split('|').pop()
      const copy = async value => { try { await navigator.clipboard.writeText(value); notify('已复制', 'ok') } catch { notify('剪贴板不可用，请选中文字手动复制。', 'error') } }
      return h('div', { className: 'bfy-router' },
        h('div', { className: 'bfy-r-heading' }, h('h2', null, '接入其他软件'), h('span', { className: 'bfy-r-state', 'data-connected': running ? '1' : '0' }, running ? '运行中' : '未开启')),
        h('p', { className: 'bfy-note' }, '只转发账号渠道。本机软件填入地址、访问密钥和模型即可。'),
        gateway?.error && h('div', { className: 'bfy-alert', 'data-kind': 'error' }, gateway.error),
        gateway?.enabled && h('p', { className: 'bfy-note' }, '已记住开启状态，下次启动大肥鱼会自动恢复。'),
        h('div', { className: 'bfy-actions' }, h('button', { className: 'bfy-btn', 'data-primary': '1', disabled: busy, onClick: () => control(running ? 'stop' : 'start') }, busy ? '处理中…' : running ? '停用反代' : '启用账号反代')),
        running && h(Fragment, null,
          Panel({ title: '接口地址 · Chat / Responses / Anthropic' }, h('div', { className: 'bfy-code' }, base), h('button', { className: 'bfy-btn', onClick: () => copy(base) }, '复制地址'), h('p', { className: 'bfy-note' }, '支持 /v1/chat/completions、/v1/responses 和 /v1/messages；均使用同一个访问 Key。')),
          Panel({ title: '访问密钥' }, h('button', { className: 'bfy-btn', onClick: async () => { try { const key = await api('/key/reveal', { method: 'POST' }); await copy(key.key) } catch(e) { notify(e.message, 'error') } } }, '复制访问 Key')),
          Panel({ title: '可用账号模型' }, h('div', { className: 'bfy-cand' }, models.map(id => h('button', { key: id, onClick: () => copy(id) }, id))))),
        h('details', { className: 'bfy-r-advanced' }, h('summary', null, '接入说明与高级方式'),
          h('p', { className: 'bfy-note' }, '仅同机访问。端口冲突会自动选择空闲端口，以实际地址为准。模型开关同时影响反代。启停状态会保存，开启后随下次启动自动恢复。'),
          h('div', { className: 'bfy-code' }, 'model = ' + (model || '连接账号后选择模型'))))
    }

    const ROUTER_ICONS = {
      'qodercn': 'data:image/png;base64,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',
      'qoder': 'data:image/png;base64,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',
      'cline': 'data:image/png;base64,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',
      'raccoon': 'data:image/png;base64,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',
      'zcode': 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAgklEQVR42u3XsRGAIAyF4UxgYe0g7j+FpZtgRwN36stLAhruqP+v4ICIdNaybsViy92yCj+CeMW7CO94gwgFRMUrIgFTAPbzgPe/Aa5nAInTAGicAtDE1QBtXAVgxGEAeuIpAFYYArDj81xEoQDLd+A1ID8k3wTkXDDEaDbEcBo1nl/XXoK4yMqvMgAAAABJRU5ErkJggg==',
    }


    // Account Router: channel -> accounts/models -> advanced diagnostics.
    function compactNumber(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return value >= 1000 ? (value / 1000).toFixed(1).replace(/\.0$/, '') + 'K' : String(Math.round(value * 100) / 100)
    }
    function maskLabel(value) {
      return String(value ?? '').replace(/(\d{3})\d{4,}(\d{2})/g, '$1******$2')
    }
    function RouterCard({ channel, balances = {}, busy, act, connect }) {
      const rows = channel.accounts ?? []
      const [rename, setRename] = useState({ id: '', label: '' })
      const [modelSearch, setModelSearch] = useState('')
      const connected = rows.some(a => a.state !== 'connecting' && a.state !== 'needs-relogin')
      const enabled = rows.filter(a => a.enabled).length
      const models = channel.models ?? []
      const activeModels = models.filter(m => !m.disabled && !m.dead).length
      const visibleModels = models.filter(m => (m.name + ' ' + m.id).toLowerCase().includes(modelSearch.toLowerCase()))
      const move = (index, delta) => { const orderedIds = rows.map(a => a.id); [orderedIds[index], orderedIds[index + delta]] = [orderedIds[index + delta], orderedIds[index]]; return act('reorder', channel.id, { orderedIds }) }
      const values = rows.filter(a => a.enabled).map(a => balances[a.id])
      const known = values.length > 0 && values.every(b => b?.balance && typeof b.balance.total === 'number')
      const units = [...new Set(values.flatMap(b => (b?.balance?.packages ?? []).map(p => p.unit))) ]
      const total = known && units.length <= 1 ? values.reduce((sum, b) => sum + b.balance.total, 0) : undefined
      const action = (label, name, extra = {}, disabled = false) => h('button', { type: 'button', className: 'bfy-r-action', disabled: Boolean(busy) || disabled, onClick: () => act(name, channel.id, extra), title: name === 'test' ? '会发送少量真实模型请求，使用该账号额度' : undefined }, label)
      return h('article', { className: 'bfy-r-card', 'data-channel': channel.id, style: { '--channel-color': channel.color } },
        h('div', { className: 'bfy-r-identity' },
          ROUTER_ICONS[channel.id] ? h('img', { className: 'bfy-r-icon', src: ROUTER_ICONS[channel.id], alt: '' }) : h('span', { className: 'bfy-r-icon bfy-r-letter', 'aria-hidden': 'true' }, channel.mark),
          h('div', { className: 'bfy-r-name' }, h('strong', null, channel.name), h('span', null, channel.vendor)),
          h('span', { className: 'bfy-r-state', 'data-connected': connected ? '1' : '0' }, channel.available === false ? '引擎未就绪' : connected ? '已连接' : '未连接')),
        h('p', { className: 'bfy-r-description' }, channel.note),
        h('div', { className: 'bfy-r-metrics' }, h('span', null, '账号 ', h('b', null, enabled + '/' + rows.length)), h('span', null, '模型 ', h('b', null, activeModels + '/' + models.length)), h('span', null, '剩余额度 ', h('b', { className: 'bfy-r-credit', title: known ? String(total) + ' ' + (units[0] ?? 'credits') : '余额查询中或未查询成功，展开账号查看原因' }, compactNumber(total)))),
        h('details', { className: 'bfy-r-disclosure' },
          h('summary', { className: 'bfy-r-summary' }, h('code', null, channel.id), connected ? h('span', { className: 'bfy-r-expand' }, '管理 ', h('span', { className: 'bfy-r-arrow' }, '⌄')) : null),
          h('div', { className: 'bfy-r-tools' },
            h('button', { type: 'button', className: 'bfy-r-action', disabled: Boolean(busy) || channel.available === false, onClick: () => connect(channel.id) }, '添加账号'),
            action('续期', 'refreshAll', {}, !connected), action('刷新余额', 'balances', {}, !connected), action('一键领取', 'claim', {}, !connected)),
          h('details', { className: 'bfy-r-section', open: connected }, h('summary', null, '账号 (' + rows.length + ')'),
            rows.length === 0 ? h('p', { className: 'bfy-note' }, '连接自己的账号后即可管理。') : rows.map((a, index) => {
              const b = balances[a.id] ?? balances['channel:' + channel.id]
              return h('div', { className: 'bfy-r-account', key: a.id },
                h('strong', { title: maskLabel(a.label) }, maskLabel(a.label)),
                h('span', { className: 'bfy-r-account-meta' }, a.state === 'connecting' ? '授权中…' : a.state === 'needs-relogin' ? '需要重新登录' : a.enabled ? '已启用' : '已停用', a.expiresAt ? ' · ' + (a.expiresAt <= Date.now() ? '已过期' : Math.max(1, Math.ceil((a.expiresAt - Date.now()) / 86400000)) + '天后过期') : ''),
                h('span', { className: 'bfy-r-badge', 'data-error': b?.error ? '1' : '0', title: b?.error ?? (b?.checkedAt ? '更新于 ' + new Date(b.checkedAt).toLocaleTimeString() : '打开页面自动查询') }, b?.balance ? '剩余 ' + compactNumber(b.balance.total) : b?.error ? '额度未知' : '查询中…'),
                h('div', { className: 'bfy-r-row-actions' }, action('测试', 'test', { accountId: a.id }, a.state === 'connecting'), a.refreshable ? action('续期', 'refresh', { accountId: a.id }) : h('button', { className: 'bfy-r-action', disabled: Boolean(busy), onClick: () => connect(channel.id) }, '重新登录'), action(a.enabled ? '停用' : '启用', 'toggle', { accountId: a.id, enabled: !a.enabled }), action('移除', 'delete', { accountId: a.id })),
                h('details', { className: 'bfy-r-account-options' }, h('summary', null, '管理与冷却', a.cooldowns?.length ? ' · ' + a.cooldowns.length + ' 个模型等待恢复' : ''),
                  h('div', { className: 'bfy-r-tools' }, h('input', { 'aria-label': '账号名称 ' + a.id, maxLength: 60, value: rename.id === a.id ? rename.label : maskLabel(a.label), onChange: e => setRename({ id: a.id, label: e.target.value }) }), action('保存名称', 'rename', { accountId: a.id, label: rename.id === a.id ? rename.label : a.label }, rename.id !== a.id || !rename.label.trim()), h('button', { className: 'bfy-r-action', disabled: Boolean(busy) || index === 0, onClick: () => move(index, -1), 'aria-label': '上移账号 ' + (index + 1) }, '↑'), h('button', { className: 'bfy-r-action', disabled: Boolean(busy) || index === rows.length - 1, onClick: () => move(index, 1), 'aria-label': '下移账号 ' + (index + 1) }, '↓')),
                  a.refreshError && h('p', { className: 'bfy-note' }, a.refreshError),
                  a.cooldowns?.length ? h(Fragment, null, a.cooldowns.map(c => h('p', { className: 'bfy-note', key: c.model }, c.model, ' · ', new Date(c.until).toLocaleString(), ' 后可重试')), action('重测冷却模型', 'retestLimits', { accountId: a.id }), action('清除本机冷却标记', 'resetLimits', { accountId: a.id }), h('p', { className: 'bfy-note' }, '清除标记不会恢复服务端额度；重测会发送真实请求。')) : h('p', { className: 'bfy-note' }, '没有尚未结束的本机冷却记录。')))
            })),
          h('details', { className: 'bfy-r-section' }, h('summary', null, '模型 (' + models.length + ')'),
            h('input', { type: 'search', 'aria-label': '搜索 ' + channel.name + ' 模型', placeholder: '搜索模型名称或 ID', value: modelSearch, onChange: e => setModelSearch(e.target.value) }),
            h('div', { className: 'bfy-r-tools' }, h('span', { className: 'bfy-note' }, '已开启 ' + activeModels + '/' + models.length), action('全部开启', 'models', { disabled: false }, !models.length), action('全部关闭', 'models', { disabled: true }, !models.length)),
            h('div', { className: 'bfy-r-models' }, models.length === 0 ? h('p', { className: 'bfy-note' }, '暂无可发现模型') : visibleModels.length === 0 ? h('p', { className: 'bfy-note' }, '没有匹配的模型') : visibleModels.map(m => h('div', { className: 'bfy-r-model', key: m.id, 'data-disabled': m.disabled ? '1' : '0' }, h('span', { title: m.name }, m.name), h('span', { className: 'bfy-note' }, m.dead ? '已失效' : m.disabled ? '已隐藏' : '可用'), action(m.disabled ? '开启' : '关闭', 'model', { modelId: m.id, disabled: !m.disabled }, m.dead))))),
          typeof channel.permanentLocked === 'boolean' && h('label', { className: 'bfy-note' }, h('input', { type: 'checkbox', checked: channel.permanentLocked, disabled: Boolean(busy), onChange: e => act('permanentLock', channel.id, { locked: e.target.checked }) }), '只使用每日积分，保留永久积分')),
        !connected && h('div', { className: 'bfy-r-connect' }, h('button', { type: 'button', className: 'bfy-r-primary', disabled: Boolean(busy) || channel.available === false, onClick: () => connect(channel.id) }, '连接')))
    }
    function RouterView({ data, balances, busy, act, connect, search = '', setSearch = () => {}, filter = 'all', setFilter = () => {} }) {
      const channels = data.channels ?? []
      const connected = channels.filter(c => c.accounts?.length > 0).length
      const count = channels.reduce((sum, c) => sum + (c.accounts?.length ?? 0), 0)
      const visible = channels.filter(c => [c.name, c.vendor, c.id].join(' ').toLowerCase().includes(search.toLowerCase()) && (filter === 'all' || (filter === 'connected' ? c.accounts?.length > 0 : !c.accounts?.length)))
      const auto = data.autoCheckin
      return h('div', { className: 'bfy-router' },
        h('div', { className: 'bfy-r-heading' }, h('div', null, h('h2', null, '账号 Router'), h('p', null, '账号渠道')), h('div', { className: 'bfy-r-heading-counts' }, h('span', { className: 'bfy-r-state', 'data-connected': connected ? '1' : '0' }, connected + '/' + channels.length + ' 已连接'), h('span', { className: 'bfy-r-state' }, '账号 ' + count))),
        h('div', { className: 'bfy-r-auto' }, h('label', null, h('input', { type: 'checkbox', role: 'switch', checked: auto?.enabled === true, disabled: Boolean(busy) || !auto, onChange: e => act('autoCheckin', undefined, { enabled: e.target.checked }) }), '每日自动签到'), auto && h('span', { className: 'bfy-r-state', 'data-connected': auto.ranToday ? '1' : '0' }, auto.running ? '签到中…' : auto.ranToday ? '今日已自动签到' : '等待签到'), h('span', { className: 'bfy-note' }, auto?.lastResult ? '上次结果：' + auto.lastResult : '连接渠道后可自动领取支持的积分')),
        auto?.channels?.length > 0 && h('details', null, h('summary', null, '各渠道签到结果'), auto.channels.map(c => h('p', { key: c.provider, className: 'bfy-note' }, (channels.find(x => x.id === c.provider)?.name ?? c.provider) + ' · ' + c.text))),
        h('div', { className: 'bfy-r-filters' }, h('label', null, '搜索渠道、厂商或 ID', h('input', { type: 'search', placeholder: '搜索渠道、厂商或 ID', value: search, onChange: e => setSearch(e.target.value) })), h('label', null, '连接状态', h('select', { value: filter, onChange: e => setFilter(e.target.value) }, h('option', { value: 'all' }, '全部'), h('option', { value: 'connected' }, '已连接'), h('option', { value: 'disconnected' }, '未连接')))),
        h('p', { className: 'bfy-r-result' }, visible.length + ' / ' + channels.length + ' 个渠道'),
        visible.length ? visible.map(c => h(RouterCard, { key: c.id, channel: c, balances, busy, act, connect })) : h('p', { className: 'bfy-note' }, '没有符合条件的渠道'),
        h('details', { className: 'bfy-r-advanced' }, h('summary', null, '账号与额度说明'), h('p', { className: 'bfy-note' }, '连接、选号和推理由白饭鱼独立账号引擎完成，无需安装 OFM。不同渠道额度分别计算；连接成功后可点击测试确认调用。账号积分或订阅仍会消耗。')))
    }
    function AccountsTab({ notify }) {
      const [data, setData] = useState(undefined)
      const [balances, setBalances] = useState({})
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      const [login, setLogin] = useState(null)
      const [search, setSearch] = useState('')
      const [filter, setFilter] = useState('all')
      const getBalances = useCallback(async channel => {
        try {
          const result = await api('/router/balances?channel=' + encodeURIComponent(channel), { timeout: 60000 })
          setBalances(current => {
            const next = { ...current }
            for (const row of result.accounts ?? []) next[row.accountId] = { ...row, checkedAt: result.checkedAt }
            return next
          })
        } catch (e) { setBalances(current => ({ ...current, ['channel:' + channel]: { error: '余额查询失败，请稍后刷新' } })); throw e }
      }, [])
      const refresh = useCallback(async () => {
        try {
          const result = await api('/router', { timeout: 20000 })
          setData(result); setError('')
          const pendingChannel = result.channels?.find(c => c.accounts?.some(a => a.login))
          const pendingAccount = pendingChannel?.accounts.find(a => a.login)
          if (pendingAccount) setLogin(current => current ?? { channel: pendingChannel.id, accountId: pendingAccount.id, url: pendingAccount.login.url, at: pendingAccount.login.at })
          for (const c of result.channels ?? []) if (c.accounts?.length) void getBalances(c.id).catch(() => {})
        } catch (e) { setError(e.message) }
      }, [getBalances])
      useEffect(() => { void refresh() }, [refresh])
      useEffect(() => {
        const timer = setInterval(() => { if (!document.hidden) void refresh() }, 60000)
        return () => clearInterval(timer)
      }, [refresh])
      const call = async (action, channel, extra = {}) => api('/router/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, channel, ...extra }), timeout: 95000 })
      const act = async (action, channel, extra = {}) => {
        if (busy) return
        if (action === 'delete' && !window.confirm('移除该账号及其渠道凭据？需要重新授权才能恢复。')) return
        setBusy(action)
        try {
          if (action === 'balances') { await getBalances(channel); notify('余额已刷新', 'ok'); return }
          const result = await call(action, channel, extra)
          const failed = result?.success === false || result?.ok === false || (result?.summary?.failed ?? 0) > 0
          if (action === 'claim' && result?.summary) { const summary = result.summary; notify('领取完成：' + summary.claimed + ' 个成功，' + summary.alreadyClaimed + ' 个已领取，' + summary.failed + ' 个失败', failed ? 'error' : 'ok'); await refresh(); return }
          notify(action === 'test' ? (failed ? '账号测试未通过，请续期或检查渠道状态。' : '账号测试通过' + (Number.isFinite(result?.ms) ? '（' + result.ms + ' ms）' : '')) : failed ? '部分操作未完成，请稍后重试。' : '已完成', failed ? 'error' : 'ok')
          await refresh()
        } catch (e) { notify(e.message, 'error') }
        finally { setBusy('') }
      }
      const connect = async channel => {
        if (busy) return
        let popup
        try { popup = window.open('about:blank', '_blank'); if (popup) popup.opener = null } catch { /* manual fallback */ }
        setBusy('connect')
        try {
          const result = await call('connect', channel)
          if (!result?.accountId) throw new Error('账号引擎未返回授权流程')
          const url = result.loginUrl ?? ''
          if (url) {
            const parsed = new URL(url)
            if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('授权地址不受支持')
            if (popup && !popup.closed) popup.location.replace(url)
          } else popup?.close()
          setLogin({ channel, accountId: result.accountId, url, at: Date.now() }); await refresh()
        } catch (e) { popup?.close(); notify(e.message, 'error') }
        finally { setBusy('') }
      }
      useEffect(() => {
        if (!login) return undefined
        let alive = true, pending = false
        const timer = setInterval(async () => {
          if (pending) return
          if (Date.now() - login.at > 600000) { setLogin(null); notify('授权等待已过期，请重新连接。', 'error'); return }
          pending = true
          try {
            const value = await call('poll', login.channel, { accountId: login.accountId })
            if (alive && value?.done) { setLogin(null); notify(value.success === false ? value.error || '授权未完成，请重新连接。' : '账号已连接', value.success === false ? 'error' : 'ok'); await refresh() }
          } catch (e) { if (alive) setError('暂时无法确认授权状态：' + e.message) }
          finally { pending = false }
        }, 3000)
        return () => { alive = false; clearInterval(timer) }
      }, [login, refresh])
      if (!data) return error ? h('div', { className: 'bfy-alert', 'data-kind': 'error' }, error, h('button', { onClick: refresh }, '重试')) : h('div', { className: 'bfy-skeleton' })
      return h(Fragment, null,
        error && h('div', { className: 'bfy-alert', 'data-kind': 'error' }, error),
        login && h('div', { className: 'bfy-r-login', role: 'status' }, h('strong', null, '等待授权完成…'), h('span', null, login.channel === 'trae' ? '官方页面登录后，还需点击“登录并打开 TraeWork”。完成后自动确认，无需复制凭据。' : '完成后自动确认，无需复制凭据。'), login.url && h('a', { href: login.url, target: '_blank', rel: 'noopener noreferrer' }, '打开授权页'), h('button', { onClick: async () => { try { const value = await call('cancelLogin', login.channel, { accountId: login.accountId }); setLogin(null); notify(value.cancelled ? '已取消授权并清理等待中的账号' : '账号已完成授权', 'ok'); await refresh() } catch(e) { notify(e.message, 'error') } } }, '取消授权')),
        h(RouterView, { data, balances, busy, act, connect, search, setSearch, filter, setFilter }))
    }

    function capabilityChips(capabilities = {}) {
      const size = value => value == null ? '未知' : value >= 1e6 ? (value / 1e6).toFixed(1) + 'M' : value >= 1000 ? Math.round(value / 1000) + 'K' : String(value)
      return h('span', { className: 'bfy-chain-caps' },
        h('span', { className: 'bfy-chip' }, '上下文 ' + size(capabilities.contextWindow)),
        h('span', { className: 'bfy-chip' }, '最长输出 ' + size(capabilities.maxOutput)),
        capabilities.vision === true ? h('span', { className: 'bfy-chip' }, '视觉') : capabilities.vision == null ? h('span', { className: 'bfy-chip', title: '未确认所有可用成员均支持图像，链路不声明视觉能力' }, '视觉未知') : null)
    }
    function RoutingView({ data, draft, setDraft = () => {}, busy = false, save = () => {}, remove = () => {}, edit = () => {}, create = () => {}, picker = false, setPicker = () => {}, search = '', setSearch = () => {}, copy = () => {} }) {
      const models = data.models ?? []
      const byId = new Map(models.map(m => [m.id, m]))
      const selected = draft?.members?.map(id => byId.get(id)).filter(Boolean) ?? []
      const minimum = key => selected.length && selected.every(m => m[key] > 0) ? Math.min(...selected.map(m => m[key])) : null
      const capabilities = { contextWindow: minimum('contextWindow'), maxOutput: minimum('maxOutput'), vision: selected.length && selected.every(m => m.vision === true) ? true : selected.some(m => m.vision === false) ? false : null }
      const move = (index, offset) => {
        const next = [...draft.members], target = index + offset
        if (target < 0 || target >= next.length) return
        ;[next[index], next[target]] = [next[target], next[index]]
        setDraft({ ...draft, members: next })
      }
      return h('div', { className: 'bfy-routing' },
        h('section', { className: 'bfy-routing-hero' }, h('h2', null, '路由'), h('p', null, '把账号模型串成一条降级链：链上第一个失败就换下一个，对调用方始终只有一个模型 ID。'), h('div', { className: 'bfy-routing-count' }, h('span', { className: 'bfy-chip' }, '已存链路 ' + data.routes.length))),
        h('div', { className: 'bfy-routing-heading' }, h('strong', null, '已存链路'), h('span', { className: 'bfy-note' }, '链路按输入顺序保存；暂不可用的成员仍保留，恢复后自动回到链中。')),
        draft && h('section', { className: 'bfy-chain-editor', 'aria-label': '链路编辑器' },
          h('div', { className: 'bfy-chain-fields' }, h('label', null, '名称', h('input', { 'aria-label': '链路名称', maxLength: 80, value: draft.name, disabled: busy, onChange: e => setDraft({ ...draft, name: e.target.value }) })),
            h('label', null, '策略', h('select', { 'aria-label': '链路策略', value: draft.strategy, disabled: busy, onChange: e => setDraft({ ...draft, strategy: e.target.value }) }, h('option', { value: 'fallback' }, '顺序降级'), h('option', { value: 'round-robin' }, '轮询降级'))),
            draft.strategy === 'round-robin' && h('label', null, '每个起点连续使用', h('input', { type: 'number', min: 1, max: 100, value: draft.stickyLimit ?? 1, 'aria-label': '轮询连续使用次数', onChange: e => setDraft({ ...draft, stickyLimit: Number(e.target.value) }) })),
            h('label', { className: 'bfy-chain-switch' }, h('input', { type: 'checkbox', role: 'switch', checked: draft.enabled, disabled: busy, onChange: e => setDraft({ ...draft, enabled: e.target.checked }) }), '启用')),
          h('div', { className: 'bfy-chain-members-label' }, h('strong', null, '成员（按顺序）'), h('span', null, draft.members.length + ' 个成员')),
          h('div', { className: 'bfy-chain-members' }, draft.members.map((id, i) => {
            const model = byId.get(id)
            return h('div', { className: 'bfy-chain-member', key: id }, h('span', { className: 'bfy-chain-model', title: id }, model?.name ?? id),
              model ? capabilityChips({ contextWindow: model.contextWindow, maxOutput: model.maxOutput, vision: model.vision }) : h('span', { className: 'bfy-chip' }, '暂不可用'),
              h('div', { className: 'bfy-chain-moves' }, h('button', { 'aria-label': '上移成员 ' + (i + 1), disabled: busy || i === 0, onClick: () => move(i, -1) }, '↑'), h('button', { 'aria-label': '下移成员 ' + (i + 1), disabled: busy || i === draft.members.length - 1, onClick: () => move(i, 1) }, '↓'), h('button', { disabled: busy, onClick: () => setDraft({ ...draft, members: draft.members.filter(member => member !== id) }) }, '移除')))
          })),
          h('div', { className: 'bfy-chain-intersection' }, '链路能力交集 ', capabilityChips(capabilities)),
          h('button', { className: 'bfy-r-action', disabled: busy || draft.members.length >= 16, 'aria-expanded': picker, onClick: () => setPicker(!picker) }, picker ? '收起成员选择' : '添加成员'),
          picker && h('div', { className: 'bfy-chain-picker' }, h('input', { type: 'search', 'aria-label': '搜索账号模型', placeholder: '搜索模型或渠道', value: search, onChange: e => setSearch(e.target.value) }), h('div', null, models.filter(m => !draft.members.includes(m.id) && [m.name, m.channel, m.id].join(' ').toLowerCase().includes(search.toLowerCase())).map(m => h('button', { key: m.id, disabled: busy || draft.members.length >= 16, onClick: () => setDraft({ ...draft, members: [...draft.members, m.id] }) }, h('span', null, m.name), h('code', null, m.channel))))),
          h('details', { className: 'bfy-r-advanced' }, h('summary', null, '等待期限与能力说明'),
            h('div', { className: 'bfy-chain-fields' }, h('label', null, '首个内容等待（秒）', h('input', { type: 'number', min: 1, max: 180, value: draft.firstContentMs / 1000, onChange: e => setDraft({ ...draft, firstContentMs: Number(e.target.value) * 1000 }) })), h('label', null, '总等待期限（秒）', h('input', { type: 'number', min: 1, max: 600, value: draft.totalMs / 1000, onChange: e => setDraft({ ...draft, totalMs: Number(e.target.value) * 1000 }) }))),
            h('p', { className: 'bfy-note' }, '能力取当前可用成员的交集；有成员缺少元数据时显示未知，不按默认值猜测。首个输出前可以降级；已经输出文本、思考或工具事件后不重放。用户取消不触发备用。兼容引擎内部可能自行重试，无法据此推断物理次数或实际扣额。')),
          h('div', { className: 'bfy-actions' }, h('button', { className: 'bfy-r-primary', disabled: busy || !draft.name.trim() || !draft.members.length, onClick: save }, busy ? '保存中…' : '保存链路'), h('button', { className: 'bfy-r-action', disabled: busy, onClick: () => setDraft(null) }, '取消编辑'))),
        h('button', { className: 'bfy-r-primary bfy-chain-new', disabled: busy, onClick: create }, '新建链路'),
        h('div', { className: 'bfy-chain-cards' }, data.routes.map(route => h('article', { className: 'bfy-chain-card', key: route.id },
          h('div', { className: 'bfy-chain-cardtitle' }, h('strong', null, route.name), h('span', { className: 'bfy-r-state', 'data-connected': route.available ? '1' : '0' }, route.available ? '可用' : route.enabled ? '暂无可用成员' : '已停用')),
          h('div', { className: 'bfy-note bfy-chain-id' }, h('code', null, route.id), h('span', null, (route.strategy === 'round-robin' ? '轮询降级' : '顺序降级') + ' · ' + route.members.length + ' 个成员')),
          h('div', { className: 'bfy-note' }, '链路能力交集 ', capabilityChips(route.capabilities)),
          h('div', { className: 'bfy-chain-resolved' }, h('span', { className: 'bfy-note' }, '解析为'), route.resolved.length ? route.resolved.map(m => h('span', { className: 'bfy-chip', key: m.id, title: m.channel }, m.name)) : h('span', { className: 'bfy-note' }, '暂无可调用成员')),
          route.missing.length > 0 && h('p', { className: 'bfy-note' }, '不在清单中的成员：' + route.missing.join('、')),
          h('p', { className: 'bfy-note' }, '链路定义持久保存。成员暂时消失时仅跳过；恢复后自动回到原顺序。重命名不改变模型 ID。'),
          h('div', { className: 'bfy-actions' }, h('button', { className: 'bfy-r-action', disabled: busy, onClick: () => edit(route) }, '编辑'), h('button', { className: 'bfy-r-action', disabled: busy, onClick: () => remove(route) }, '删除'), h('button', { className: 'bfy-r-action', onClick: () => copy(route.id) }, '复制模型 ID'))))),
        data.routes.length === 0 && h('p', { className: 'bfy-note' }, '尚无链路。新建后添加自己的账号模型，按优先顺序排列并保存。'))
    }
    function RoutingTab({ notify }) {
      const [data, setData] = useState(undefined)
      const [draft, setDraft] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [picker, setPicker] = useState(false)
      const [search, setSearch] = useState('')
      const refresh = useCallback(async () => { try { const result = await api('/routes', { timeout: 15000 }); setData(result); setError(''); return result } catch (e) { setError(e.message) } }, [])
      useEffect(() => { void refresh() }, [refresh])
      const mutate = async body => {
        setBusy(true)
        try { const result = await api('/routes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, revision: data.revision }), timeout: 20000 }); await refresh(); notify('链路已保存，模型目录和运行中的反代已更新。', 'ok'); return result }
        catch (e) { notify(e.message, 'error'); if (e.status === 409) await refresh() }
        finally { setBusy(false) }
      }
      const save = async () => { const result = await mutate({ action: 'save', route: draft }); if (result) { setDraft(null); setPicker(false) } }
      const remove = async route => {
        if (!window.confirm('删除链路“' + route.name + '”？账号和成员模型不会被删除。')) return
        const result = await mutate({ action: 'delete', id: route.id }); if (result && draft?.id === route.id) setDraft(null)
      }
      const edit = route => { setDraft({ id: route.id, name: route.name, strategy: route.strategy, enabled: route.enabled, members: [...route.members], firstContentMs: route.firstContentMs, totalMs: route.totalMs, stickyLimit: route.stickyLimit ?? 1 }); setPicker(false) }
      if (!data) return error ? h('div', { className: 'bfy-alert', 'data-kind': 'error' }, error, h('button', { onClick: refresh }, '重试')) : h('div', { className: 'bfy-skeleton' })
      return h(Fragment, null, error && h('div', { className: 'bfy-alert', 'data-kind': 'error' }, error), h(RoutingView, { data, draft, setDraft, busy, save, remove, edit,
        create: () => { setDraft({ name: '新链路', enabled: true, strategy: 'fallback', members: [], firstContentMs: 45000, totalMs: 180000 }); setPicker(true) }, picker, setPicker, search, setSearch,
        copy: async id => { try { await navigator.clipboard.writeText(id); notify('反代模型 ID 已复制；DSH 原生选择器中位于白饭鱼分组。', 'ok') } catch { notify('请从链路卡片选中模型 ID 手动复制。', 'error') } } }))
    }

    // ── 渠道：宿主已有的 OFM 渠道网关，一键加进白名单 ────────────────────────
    function useChannels() {
      const [state, setState] = useState(undefined)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const refresh = useCallback(async () => {
        try {
          setState(await api('/channels', { timeout: 15000 }))
          setError('')
        } catch (e) { setError(e?.message ?? String(e)) }
      }, [])
      useEffect(() => { void refresh() }, [refresh])
      const apply = useCallback(async patch => {
        setBusy(true)
        try {
          await api('/channels/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })
          await refresh()
          return true
        } catch (e) { setError(e?.message ?? String(e)); return false }
        finally { setBusy(false) }
      }, [refresh])
      return { state, error, busy, refresh, apply }
    }

    function ChannelsTab({ notify }) {
      const { state, error, busy, refresh, apply } = useChannels()
      if (error) return h('div', { className: 'bfy-alert', 'data-kind': 'error' }, `渠道接口不可用：${error}`)
      if (state === undefined) return h('div', { className: 'bfy-skeleton' })
      const gateway = state.gateway ?? {}
      const groups = state.groups ?? []
      const hasOpencode = groups.some(group => group.provider === 'opencode')
      const total = groups.reduce((sum, group) => sum + group.models.length, 0)

      const toggle = async (lane, whitelisted) => {
        const ok = await apply(whitelisted ? { remove: [lane] } : { add: [lane] })
        if (ok) notify(whitelisted ? `已移出白名单：${lane}` : `已加入白名单：${lane}`, 'ok')
      }

      return [
        Panel({ title: '账号引擎模型', hint: '账号页、原生选择器和反代共用这份目录' },
          h('div', { className: 'bfy-kpis' },
            h('div', { className: 'bfy-kpi' }, h('div', { className: 'bfy-kv' }, '网关地址'),
              h('div', { className: 'bfy-knum', 'data-warn': gateway.available ? '0' : '1', title: gateway.url }, gateway.url ?? '—')),
            h('div', { className: 'bfy-kpi' }, h('div', { className: 'bfy-kv' }, '状态'),
              h('div', { className: 'bfy-knum' }, gateway.available ? '可达' : '不可达')),
            h('div', { className: 'bfy-kpi' }, h('div', { className: 'bfy-kv' }, '可加入渠道'),
              h('div', { className: 'bfy-knum' }, String(total)))),
          h('div', { className: 'bfy-note' },
            gateway.available
              ? '账号连接、续期、选号和推理均由白饭鱼独立引擎负责。'
              : `网关${gateway.reason ? `：${gateway.reason}` : '不可达'}。若端口被另一个 DSH 实例占用，给本实例设 DSH_OPENAI_GATEWAY_PORT 后重启。`),
          h('div', { className: 'bfy-actions' },
            h('button', { className: 'bfy-btn', disabled: busy, onClick: () => void refresh() }, '重新探测'))),

        !gateway.available && null,
        gateway.available && groups.length === 0 && h('div', { key: 'empty', className: 'bfy-alert' }, '还没有可用账号模型，请到账号 Router 连接自己的账号。'),

        gateway.available && groups.map(group => Panel({
          key: group.provider, title: group.provider, hint: `${group.models.length} 个模型`,
        }, h('div', { className: 'bfy-table' }, group.lanes.map(entry => h('div', { className: 'bfy-row', key: entry.lane },
          h('span', { className: 'bfy-alias', style: { minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis' } }, entry.model),
          entry.whitelisted
            ? h('span', { className: 'bfy-chip' }, '已在白名单')
            : h('span', { className: 'bfy-chip' }, '未加入'),
          h('button', {
            className: 'bfy-btn', 'data-primary': entry.whitelisted ? '0' : '1', 'data-danger': entry.whitelisted ? '1' : '0',
            disabled: busy, onClick: () => void toggle(entry.lane, entry.whitelisted),
          }, entry.whitelisted ? '移出' : '加入')))))),

      ]
    }

    function UsageView({ data, refresh = () => {} }) {
      const telemetry = data?.telemetry ?? {}
      const states = { completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '未完整结束' }
      const engine = data?.transports?.find(t => t.kind === 'account-engine')
      return h('div', { className: 'bfy-router' },
        h('div', { className: 'bfy-r-heading' }, h('h2', null, '用量与状态'), h('button', { className: 'bfy-r-action', onClick: refresh }, '刷新')),
        h('p', { className: 'bfy-note' }, '统计本次启动以来的原生对话和反代请求，账号测试单独显示结果。Token 只累计渠道实际报告的数据，不估算费用。'),
        h('div', { className: 'bfy-r-metrics' }, h('span', null, '请求 ', h('b', null, telemetry.requests ?? 0)), h('span', null, '完成 ', h('b', null, telemetry.completed ?? 0)), h('span', null, '失败 ', h('b', null, telemetry.failed ?? 0)), h('span', null, '取消 ', h('b', null, telemetry.cancelled ?? 0)), h('span', null, '进行中 ', h('b', null, telemetry.active ?? 0))),
        h('p', { className: 'bfy-note' }, '输入 Token ' + compactNumber(telemetry.inputTokens) + ' · 输出 Token ' + compactNumber(telemetry.outputTokens) + ' · ' + (telemetry.usageReported ?? 0) + ' 次请求报告了用量'),
        h('p', { className: 'bfy-note' }, '独立账号引擎：' + (engine?.state ?? '未就绪') + ' · 当前调用不经过 OFM'),
        h('strong', null, '最近调用'),
        telemetry.recent?.length ? telemetry.recent.map((row, i) => h('div', { className: 'bfy-r-account', key: row.at + ':' + i }, h('code', { style: { overflowWrap: 'anywhere' } }, row.model), h('span', null, states[row.status] ?? row.status), h('span', { className: 'bfy-note' }, new Date(row.at).toLocaleTimeString() + ' · ' + row.durationMs + ' ms' + (row.firstContentMs === null ? '' : ' · 首个内容 ' + row.firstContentMs + ' ms')), row.code && h('span', { className: 'bfy-note' }, row.code))) : h('p', { className: 'bfy-note' }, '本次启动后还没有完成的调用。连接账号后选择白饭鱼模型即可开始。'))
    }
    function UsageTab() {
      const [data, setData] = useState(undefined)
      const [error, setError] = useState('')
      const refresh = useCallback(async () => { try { setData(await api('/runtime')); setError('') } catch(e) { setError(e.message) } }, [])
      useEffect(() => { void refresh(); const timer = setInterval(() => { if (!document.hidden) void refresh() }, 10000); return () => clearInterval(timer) }, [refresh])
      return h(Fragment, null, error && h('div', { className: 'bfy-alert', 'data-kind': 'error' }, error), h(UsageView, { data, refresh }))
    }

    // ── 页面骨架 ──────────────────────────────────────────────────────────────
    const TABS = [
      { id: 'accounts', label: '账号 Router' },
      { id: 'usage', label: '用量与状态' },
      { id: 'routing', label: '路由' },
      { id: 'key', label: '密钥' },
      { id: 'connect', label: '接入' },
    ]

    // 展示层与取数层分开：ProxyBody 只吃已解析的 status/error，因此它可以在
    // 离线测试里被直接渲染（含已拿到数据的真实分支），而 ProxyPage 负责取数。
    function ProxyBody({ status, error, refresh, notify, tab, setTab, toast }) {
      const upstreamOk = status?.upstreamDiscovery?.available === true
      const body = error
        ? h('div', { className: 'bfy-alert', 'data-kind': 'error' }, `设置 API 不可用：${error}`)
        : status === undefined
          ? h('div', { className: 'bfy-skeleton' })
          : h(Fragment, null,
            tab === 'status' && h(StatusTab, { status, refresh }),
            tab === 'accounts' && h(AccountsTab, { notify }),
            tab === 'routing' && h(RoutingTab, { notify }),
            tab === 'usage' && h(UsageTab),
            tab === 'channels' && h(ChannelsTab, { notify }),
            tab === 'lanes' && h(LanesTab, { status, refresh, notify }),
            tab === 'key' && h(KeyTab, { status, refresh, notify }),
            tab === 'connect' && h(ConnectTab, { status, notify }))
      return h('div', { className: 'bfy-root' },
        h('style', null, CSS + ROUTER_CSS + ROUTING_CSS + '.bfy-r-account-options{flex-basis:100%;padding-top:6px}.bfy-r-account-options summary{cursor:pointer;color:var(--dsw-alias-label-secondary,#bbb)}.bfy-r-account-options input,.bfy-r-section>input{max-width:100%;min-width:0;background:#242426;color:inherit;border:1px solid #45454a;border-radius:6px;padding:7px}.bfy-r-account-options .bfy-r-tools{flex-wrap:wrap}.bfy-r-section>input{width:100%;margin:10px 0}.bfy-r-account{flex-wrap:wrap}'),
        !['accounts', 'routing', 'usage'].includes(tab) && h('div', { className: 'bfy-hero' },
          h('div', { className: 'bfy-logo' }, 'BF'),
          h('div', null,
            h('h2', null, '白饭鱼 · 账号反代'),
            h('div', { className: 'bfy-sub' }, '连接自己的账号，按需展开管理。')),
          h('div', { className: 'bfy-spacer' }),
          h('span', { className: 'bfy-chip' }, '账号专用')),
        // 操作结果就地显示在页签上方：设置弹窗是独立的层叠上下文，
        // 之前那个 position:fixed 的角标会被压在弹窗下面，症状正好是「点了没反应」。
        toast && h('div', { className: 'bfy-alert', 'data-kind': toast.kind, style: { margin: '0 0 12px' } }, toast.message),
        h('div', { className: 'bfy-nav', role: 'tablist' }, TABS.filter(t => ['accounts', 'routing', 'usage', 'connect'].includes(t.id)).map(t =>
          h('button', { key: t.id, role: 'tab', 'data-active': tab === t.id ? '1' : '0', onClick: () => setTab(t.id) }, t.label))),
        body,
        h('details', { className: 'bfy-r-advanced' }, h('summary', null, '高级设置'), h('div', { className: 'bfy-nav' }, TABS.filter(t => !['accounts', 'routing', 'usage', 'connect'].includes(t.id)).map(t => h('button', { key: t.id, onClick: () => setTab(t.id) }, t.label)))))
    }

    function ProxyPage() {
      const { state: status, error, refresh } = useStatus()
      const [tab, setTab] = useState('accounts')
      const [toast, setToast] = useState(null)
      const notify = useCallback((message, kind) => {
        setToast({ message, kind, at: Date.now() })
        // 失败提示留久一点：用户可能正在别的标签页看授权页。
        setTimeout(() => setToast(current => (current && Date.now() - current.at >= (kind === 'error' ? 8000 : 3800) ? null : current)), kind === 'error' ? 8500 : 4000)
      }, [])
      return h(ProxyBody, { status, error, refresh, notify, tab, setTab, toast })
    }

    function apply(ctx) {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'baifanyu-ofm',
        order: 36,
        label: () => '白饭鱼反代',
      }, props => h(ProxyPage, props)))
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'baifanyu-ofm'
    exports.__test = { CSS, ProxyPage, ProxyBody, TABS, api, StatusTab, AccountsTab, ChannelsTab, LanesTab, KeyTab, ConnectTab, RouterView, RouterCard, compactNumber, RoutingTab, RoutingView, capabilityChips, UsageView }
    return module.exports
  },
})
