/**
 * dsh-windows-terminal — DSH Web/Desktop 客户端插件。
 *  - 右侧栏新增「Windows 终端」页：实时列出插件持有的终端、状态、控制者，提供
 *    打开 Windows Terminal / 新建 / 关闭 操作，并显示可读归属、pid 等信息；
 *  - 会话标题栏右侧工具区增加一个入口按钮，一键打开该面板；
 *  - 面板内通过同源 HTTP(/api/wt-term/*) 与 Host 插件通信，1 秒轮询一次状态。
 */
window.__ModuleLoader__.load({
  id: 'dsh-windows-terminal',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    /** 统一解析 HTTP 响应：区分“插件后端尚未挂载（纯文本 404）”与真实错误，避免把 not found 当 JSON 解析。 */
    const readJson = async (response) => {
      const text = await response.text()
      let data = null
      try { data = text ? JSON.parse(text) : null } catch {}
      if (!response.ok) {
        if (response.status === 404 && (!data || data.error === undefined)) {
          const error = new Error('BACKEND_NOT_READY')
          error.code = 'BACKEND_NOT_READY'
          throw error
        }
        const detail = data && data.error !== undefined ? String(data.error) : (text.trim().slice(0, 160) || ('HTTP ' + response.status))
        throw new Error(detail)
      }
      if (!data || typeof data !== 'object') throw new Error('响应不是合法 JSON（HTTP ' + response.status + '）')
      return data
    }

    const NS = 'dshWtTerm'

    const zh = {
      title: 'Windows 终端',
      desc: '管理 dsh-windows-terminal 的持久终端',
      refresh: '刷新',
      newBtn: '新建终端',
      openBtn: '打开 Windows Terminal',
      closeBtn: '关闭',
      confirmClose: '确认关闭？',
      cancel: '取消',
      empty: '还没有终端。点“新建终端”让插件创建一个，或在对话里让 Agent 调用 wt_open。',
      hint: '在 Windows Terminal 里直接打字即接管；F2 交还 Agent、F3 分离、F5 重绘。',
      loadErr: '读取终端列表失败：',
      backendWait: '插件后端尚未就绪（DSH 可能仍在启动，或插件未启用）；面板会自动重试…',
      openErr: '打开 Windows Terminal 失败：',
      newErr: '新建终端失败：',
      closeErr: '关闭终端失败：',
      createdOpened: '已新建终端并在 Windows Terminal 中打开',
      createdOnly: '已新建终端',
      opened: '已在 Windows Terminal 中打开',
      closed: '已关闭终端',
      stateRunning: '运行中',
      stateExited: '已退出',
      stateFailed: '失败',
      controlAgent: 'Agent 控制中',
      controlUser: '你已接管',
      originAgent: 'Agent',
      originUser: '用户',
      btnTitle: '打开 Windows 终端管理面板',
      shellTitle: '新建终端使用的 shell',
      wtProfileInstall: '注册 WT 配置',
      wtProfileRemove: '移除 WT 配置',
      wtProfileOn: '已注册 Windows Terminal「DSH 终端」配置（重启 WT 后新标签菜单可见）',
      wtProfileOff: '未注册 Windows Terminal「DSH 终端」配置',
      wtProfileChecking: '正在检查 Windows Terminal 配置…',
      wtProfileErr: '修改 Windows Terminal 配置失败：',
      wtProfileDoneOn: '已写入 Windows Terminal 配置',
      wtProfileDoneOff: '已移除 Windows Terminal 配置',
    }
    const en = {
      title: 'Windows Terminal',
      desc: 'Manage the persistent terminals owned by dsh-windows-terminal',
      refresh: 'Refresh',
      newBtn: 'New terminal',
      openBtn: 'Open Windows Terminal',
      closeBtn: 'Close',
      confirmClose: 'Confirm close?',
      cancel: 'Cancel',
      empty: 'No terminals yet. Click “New terminal”, or ask the Agent to call wt_open in the conversation.',
      hint: 'In Windows Terminal: just type to take over; F2 hands back to the Agent, F3 detaches, F5 redraws.',
      loadErr: 'Failed to load terminals: ',
      backendWait: 'Plugin backend is not ready yet (DSH may still be starting, or the plugin is disabled). Retrying automatically…',
      openErr: 'Failed to open Windows Terminal: ',
      newErr: 'Failed to create terminal: ',
      closeErr: 'Failed to close terminal: ',
      createdOpened: 'Created and opened in Windows Terminal',
      createdOnly: 'Created terminal',
      opened: 'Opened in Windows Terminal',
      closed: 'Terminal closed',
      stateRunning: 'running',
      stateExited: 'exited',
      stateFailed: 'failed',
      controlAgent: 'Agent in control',
      controlUser: 'You have control',
      originAgent: 'Agent',
      originUser: 'user',
      btnTitle: 'Open the Windows Terminal panel',
      shellTitle: 'Shell used for new terminals',
      wtProfileInstall: 'Register WT profile',
      wtProfileRemove: 'Remove WT profile',
      wtProfileOn: 'Windows Terminal profile “DSH 终端” is registered (visible in the new-tab menu after restarting WT)',
      wtProfileOff: 'Windows Terminal profile “DSH 终端” is not registered',
      wtProfileChecking: 'Checking the Windows Terminal profile…',
      wtProfileErr: 'Failed to update the Windows Terminal profile: ',
      wtProfileDoneOn: 'Windows Terminal profile written',
      wtProfileDoneOff: 'Windows Terminal profile removed',
    }

    const CSS = [
      '.wt-panel{display:flex;flex-direction:column;height:100%;min-height:0;box-sizing:border-box;padding:10px 10px 8px;gap:8px;color:var(--dsw-alias-label-primary);font-size:12px}',
      '.wt-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.wt-head-title{display:flex;align-items:center;gap:6px;font-weight:600;font-size:13px}',
      '.wt-count{color:var(--dsw-alias-label-secondary);font-weight:400;font-variant-numeric:tabular-nums}',
      '.wt-head-actions{display:flex;gap:6px}',
      '.wt-shell{font:inherit;font-size:12px;height:26px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,#444));background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary);padding:0 6px;max-width:130px}',
      '.wt-btn{font:inherit;font-size:12px;line-height:18px;padding:3px 9px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,#444));background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap}',
      '.wt-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15))}',
      '.wt-btn:disabled{opacity:.5;cursor:default}',
      '.wt-btn-primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#4d6bfe));color:var(--dsw-alias-label-primary-foreground,#fff);border-color:transparent}',
      '.wt-btn-danger{color:var(--dsw-alias-state-error-primary,#e5484d);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 45%,transparent)}',
      '.wt-hint{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.5}',
      '.wt-msg{font-size:11px;line-height:1.45;padding:5px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.wt-msg.is-error{color:var(--dsw-alias-state-error-primary,#e5484d)}',
      '.wt-list{display:flex;flex-direction:column;gap:8px;overflow:auto;min-height:0;flex:1;padding-right:2px}',
      '.wt-card{border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,#3a3a3a));border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-layer-1,transparent);display:flex;flex-direction:column;gap:4px}',
      '.wt-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.wt-name{font-weight:600;font-size:12.5px;overflow-wrap:anywhere}',
      '.wt-pill{font-size:10.5px;line-height:16px;padding:0 6px;border-radius:999px;border:1px solid transparent;white-space:nowrap}',
      '.wt-pill-run{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2ea043) 16%,transparent);color:var(--dsw-alias-state-success-primary,#2ea043)}',
      '.wt-pill-exit{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.15));color:var(--dsw-alias-label-secondary)}',
      '.wt-pill-agent{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 16%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe)}',
      '.wt-pill-user{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 18%,transparent);color:var(--dsw-alias-state-warn-primary,#d97706)}',
      '.wt-pill-origin{color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l2,#444)}',
      '.wt-meta{color:var(--dsw-alias-label-secondary);font-size:11px;overflow-wrap:anywhere}',
      '.wt-owner{color:var(--dsw-alias-label-secondary);font-size:12px;overflow-wrap:anywhere}',
      '.wt-cwd{color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.wt-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:2px}',
      '.wt-empty{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6;padding:8px 2px}',
      '.wt-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.4;border-top:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,#3a3a3a));padding-top:6px}',
      '.wt-foot span{min-width:0;overflow-wrap:anywhere}',
      '.wt-hbtn{display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}',
      '.wt-hbtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.15));color:var(--dsw-alias-label-primary)}',
      '.wt-hbtn svg{width:14px;height:14px;display:block;flex:none}',
    ].join('\n')

    function makePanel(t) {
      return function WtTermPanel() {
        const [terminals, setTerminals] = useState([])
        const [loaded, setLoaded] = useState(false)
        const [error, setError] = useState('')
        const [waiting, setWaiting] = useState(false)
        const [notice, setNotice] = useState('')
        const [busy, setBusy] = useState('')
        const [confirmId, setConfirmId] = useState(null)
        const [shells, setShells] = useState([])
        const [shellId, setShellId] = useState('')
        const [wtProfile, setWtProfile] = useState(null)
        const aliveRef = useRef(true)
        const timerRef = useRef(0)
        const auxRef = useRef(false)

        const refreshAux = useCallback(async () => {
          try {
            const [shellsData, profileData] = await Promise.all([
              fetch('/api/wt-term/shells', { cache: 'no-store' }).then(readJson),
              fetch('/api/wt-term/wt-profile', { cache: 'no-store' }).then(readJson),
            ])
            if (!aliveRef.current) return
            if (shellsData && shellsData.ok && Array.isArray(shellsData.shells)) {
              setShells(shellsData.shells)
              setShellId((previous) => previous || (shellsData.shells[0] && shellsData.shells[0].id) || '')
            }
            if (profileData && profileData.ok) setWtProfile({ installed: profileData.installed === true, path: profileData.path || '' })
            auxRef.current = true
          } catch {
            auxRef.current = false
          }
        }, [])

        const load = useCallback(async () => {
          try {
            const response = await fetch('/api/wt-term/list', { cache: 'no-store' })
            const data = await readJson(response)
            if (!aliveRef.current) return
            if (data && data.ok) {
              setTerminals(Array.isArray(data.terminals) ? data.terminals : [])
              setError('')
              setWaiting(false)
              if (!auxRef.current) void refreshAux()
            } else {
              setWaiting(false)
              setError(t('loadErr') + String((data && data.error) || 'unknown'))
            }
          } catch (e) {
            if (!aliveRef.current) return
            if (e && e.code === 'BACKEND_NOT_READY') {
              setWaiting(true)
              setError('')
            } else {
              setWaiting(false)
              setError(t('loadErr') + String((e && e.message) || e))
            }
          } finally {
            if (aliveRef.current) setLoaded(true)
          }
        }, [refreshAux])

        useEffect(() => {
          aliveRef.current = true
          load()
          const id = setInterval(load, 1000)
          return () => {
            aliveRef.current = false
            clearInterval(id)
            if (timerRef.current) clearTimeout(timerRef.current)
          }
        }, [load])

        const setTemp = (text) => {
          setNotice(text)
          if (timerRef.current) clearTimeout(timerRef.current)
          timerRef.current = setTimeout(() => { if (aliveRef.current) setNotice('') }, 3200)
        }
        const post = async (path, body) => {
          const response = await fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body || {}),
          })
          return await readJson(response)
        }
        const reportActionError = (e, prefix) => {
          if (e && e.code === 'BACKEND_NOT_READY') {
            setWaiting(true)
            setError('')
          } else {
            setWaiting(false)
            setError(prefix + String((e && e.message) || e))
          }
        }
        const doNew = async () => {
          if (busy) return
          setBusy('new')
          try {
            const data = await post('/api/wt-term/new', { open: true, ...(shellId ? { shellId } : {}) })
            if (!data || !data.ok) {
              setError(t('newErr') + String((data && data.error) || ''))
            } else {
              setError('')
              setWaiting(false)
              if (data.launched) setTemp(t('createdOpened'))
              else {
                setTemp(t('createdOnly'))
                if (data.launchError) setError(t('openErr') + data.launchError)
              }
              await load()
            }
          } catch (e) {
            reportActionError(e, t('newErr'))
          } finally {
            if (aliveRef.current) setBusy('')
          }
        }
        const doOpen = async (id) => {
          if (busy) return
          setBusy('open:' + id)
          try {
            const data = await post('/api/wt-term/open', { id })
            if (!data || !data.ok) setError(t('openErr') + String((data && data.error) || ''))
            else { setError(''); setWaiting(false); setTemp(t('opened')) }
          } catch (e) {
            reportActionError(e, t('openErr'))
          } finally {
            if (aliveRef.current) setBusy('')
          }
        }
        const doClose = async (id) => {
          if (busy) return
          setBusy('close:' + id)
          try {
            const data = await post('/api/wt-term/close', { id })
            if (!data || !data.ok) setError(t('closeErr') + String((data && data.error) || ''))
            else { setError(''); setWaiting(false); setTemp(t('closed')); setConfirmId(null); await load() }
          } catch (e) {
            reportActionError(e, t('closeErr'))
          } finally {
            if (aliveRef.current) setBusy('')
          }
        }
        const doToggleWtProfile = async () => {
          if (busy) return
          setBusy('wt-profile')
          try {
            const data = await post('/api/wt-term/wt-profile', { action: wtProfile && wtProfile.installed ? 'remove' : 'install' })
            if (!data || !data.ok) setError(t('wtProfileErr') + String((data && data.error) || ''))
            else {
              setError('')
              setWaiting(false)
              setWtProfile({ installed: data.installed === true, path: data.path || '' })
              setTemp(data.installed ? t('wtProfileDoneOn') : t('wtProfileDoneOff'))
            }
          } catch (e) {
            reportActionError(e, t('wtProfileErr'))
          } finally {
            if (aliveRef.current) setBusy('')
          }
        }

        const stateLabel = (s) => s === 'running' ? t('stateRunning') : s === 'exited' ? t('stateExited') : t('stateFailed')
        const controlLabel = (c) => c === 'agent' ? t('controlAgent') : t('controlUser')
        const originLabel = (o) => o === 'agent' ? t('originAgent') : t('originUser')

        const children = [
          h('style', { key: 'style' }, CSS),
          h('div', { className: 'wt-head', key: 'head' },
            h('div', { className: 'wt-head-title' },
              h('span', null, t('title')),
              h('span', { className: 'wt-count' }, (waiting || (error !== '' && terminals.length === 0)) ? '—' : String(terminals.length)),
            ),
            h('div', { className: 'wt-head-actions' },
              h('button', { type: 'button', className: 'wt-btn', onClick: () => { load() }, disabled: busy !== '' }, t('refresh')),
              shells.length > 0
                ? h('select', {
                    className: 'wt-shell', value: shellId, title: t('shellTitle'), 'aria-label': t('shellTitle'),
                    disabled: busy !== '', onChange: (event) => { setShellId(event.target.value) },
                  }, shells.map((s) => h('option', { key: s.id, value: s.id }, s.name)))
                : null,
              h('button', { type: 'button', className: 'wt-btn wt-btn-primary', onClick: doNew, disabled: busy !== '' }, t('newBtn')),
            ),
          ),
          h('div', { className: 'wt-hint', key: 'hint' }, t('hint')),
        ]
        if (error) children.push(h('div', { className: 'wt-msg is-error', key: 'err' }, error))
        if (waiting) children.push(h('div', { className: 'wt-msg', key: 'waiting' }, t('backendWait')))
        if (notice) children.push(h('div', { className: 'wt-msg', key: 'notice' }, notice))
        children.push(h('div', { className: 'wt-foot', key: 'wt-profile' },
          h('span', null, wtProfile === null ? t('wtProfileChecking') : wtProfile.installed ? t('wtProfileOn') : t('wtProfileOff')),
          h('button', { type: 'button', className: 'wt-btn', onClick: doToggleWtProfile, disabled: busy !== '' || wtProfile === null },
            wtProfile && wtProfile.installed ? t('wtProfileRemove') : t('wtProfileInstall')),
        ))

        const listChildren = []
        if (!loaded) listChildren.push(h('div', { className: 'wt-empty', key: 'loading' }, '…'))
        else if (terminals.length === 0 && !error && !waiting) listChildren.push(h('div', { className: 'wt-empty', key: 'empty' }, t('empty')))
        for (const term of terminals) {
          const id = String(term.id)
          const running = term.state === 'running'
          const confirming = confirmId === id
          listChildren.push(h('div', { className: 'wt-card', key: id },
            h('div', { className: 'wt-row' },
              h('span', { className: 'wt-name' }, term.title),
              h('span', { className: 'wt-pill ' + (running ? 'wt-pill-run' : 'wt-pill-exit') }, stateLabel(term.state)),
              h('span', { className: 'wt-pill ' + (term.control === 'agent' ? 'wt-pill-agent' : 'wt-pill-user') }, controlLabel(term.control)),
              h('span', { className: 'wt-pill wt-pill-origin' }, originLabel(term.origin)),
            ),
            h('div', { className: 'wt-meta' }, '#' + id.slice(0, 8) + ' · ' + term.cols + '×' + term.rows + ' · ' + ((term.shell && term.shell.name) || '?') + ' · pid ' + term.pid),
            h('div', { className: 'wt-owner', key: 'owner' }, '归属：' + (term.ownerInfo && term.ownerInfo.text
              ? term.ownerInfo.text
              : (term.origin === 'agent' ? (term.owner ? 'Agent 终端 · #' + term.owner : 'Agent 终端') : '用户终端（用户创建）'))),
            h('div', { className: 'wt-cwd', title: term.cwd }, term.cwd),
            h('div', { className: 'wt-actions' },
              running
                ? h('button', { type: 'button', className: 'wt-btn wt-btn-primary', onClick: () => { doOpen(id) }, disabled: busy !== '' }, t('openBtn'))
                : null,
              confirming
                ? [
                    h('button', { type: 'button', key: 'yes', className: 'wt-btn wt-btn-danger', onClick: () => { doClose(id) }, disabled: busy !== '' }, t('confirmClose')),
                    h('button', { type: 'button', key: 'no', className: 'wt-btn', onClick: () => { setConfirmId(null) }, disabled: busy !== '' }, t('cancel')),
                  ]
                : h('button', { type: 'button', className: 'wt-btn', onClick: () => { setConfirmId(id) }, disabled: busy !== '' }, t('closeBtn')),
            ),
          ))
        }
        children.push(h('div', { className: 'wt-list', key: 'list' }, listChildren))
        return h('div', { className: 'wt-panel' }, children)
      }
    }

    function makeHeaderButton(t, ctx) {
      return function WtHeaderButton(props) {
        return h(React.Fragment, null,
          h('style', null, CSS),
          h('button', {
            type: 'button', className: 'wt-hbtn', title: t('btnTitle'), 'aria-label': t('btnTitle'),
            onClick: () => {
              try { ctx.sidebarRight.openTab('wt-term') } catch {}
            },
          },
            h('svg', { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
              h('rect', { x: 1.5, y: 2.5, width: 13, height: 11, rx: 2, stroke: 'currentColor', strokeWidth: 1.3 }),
              h('path', { d: 'M4 6l2.2 2L4 10', stroke: 'currentColor', strokeWidth: 1.3, fill: 'none', strokeLinecap: 'round', strokeLinejoin: 'round' }),
              h('path', { d: 'M8 10h3.5', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
            ),
            h('span', null, t('title')),
          ),
        )
      }
    }

    return {
      inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-windows-terminal.locale')
        const Panel = makePanel(t)
        const HeaderButton = makeHeaderButton(t, ctx)

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: 'dsh-windows-terminal',
          kind: 'wt-term',
          multiple: false,
          title: () => t('title'),
          guide: [{ id: 'terminals', order: 40, title: () => t('title'), description: () => t('desc') }],
        }), 'dsh-windows-terminal.tab-type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: 'dsh-windows-terminal',
        }, Panel)), 'dsh-windows-terminal.panel')

        ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'dsh-windows-terminal-open',
          order: 5,
          label: () => t('title'),
        }, HeaderButton)), 'dsh-windows-terminal.header-button')
      },
    }
  },
})
