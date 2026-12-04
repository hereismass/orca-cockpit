// A stand-in for Orca's frame API, for `pnpm preview` only: the panel's requests are answered
// from the invented data the preview wrote (window.PREVIEW), and actions only pretend. The
// colours approximate Orca's dark and light themes (`#light`).
(() => {
  const light = location.hash === '#light';
  const root = document.documentElement;
  root.classList.remove('dark', 'light');
  root.classList.add(light ? 'light' : 'dark');
  const theme = light
    ? {
        background: '#ffffff',
        foreground: '#1f2328',
        card: '#f6f8fa',
        border: '#d0d7de',
        'muted-foreground': '#59636e',
        ring: '#0969da',
      }
    : {
        background: '#141414',
        foreground: '#e6e6e6',
        card: '#1c1c1c',
        border: '#2b2b2b',
        'muted-foreground': '#9a9a9a',
        ring: '#4c8dff',
      };
  for (const [k, v] of Object.entries(theme)) root.style.setProperty(`--orca-${k}`, v);
  root.style.setProperty('--orca-radius', '6px');

  const listeners = {};
  let ticket = 0;
  const post = (event, payload) => {
    for (const fn of listeners[event] ?? []) fn(payload);
  };
  // No network. Persist only invented item/repo/phase so a reload can exercise Retry Notion.
  const previewKey = `cockpit-preview-work:${location.pathname}:${location.search}`;
  const saved = JSON.parse(sessionStorage.getItem(previewKey) || '{}');
  const apply = (id, work) => {
    const task = window.PREVIEW.show.items.find((i) => i.id === id && i.kind === 'task');
    if (!task) return;
    task.data.startWork = work;
    // Notion assigned a ticket from Ready for dev to you: it is yours now.
    if (work.phase === 'done' && task.data.ready) {
      task.data.mine = true;
      delete task.data.ready;
    }
    if (work.phase === 'done' && task.state === 'to_do') {
      task.state = 'in_progress';
      task.data.status = 'In progress';
    }
    if (!window.PREVIEW.show.items.some((i) => i.id === work.workspace)) {
      window.PREVIEW.show.items.push({
        ...task,
        id: work.workspace,
        kind: 'workspace',
        source: 'orca-workspaces',
        title: 'Ticket workspace (preview)',
        url: null,
        state: 'active',
        data: {
          project: work.repo,
          branch: 'demo-work',
          workspaceKind: 'git',
          isMain: false,
          agents: [{ agentType: 'opencode', state: 'working' }],
          agentsReported: true,
        },
      });
    }
  };
  for (const [id, work] of Object.entries(saved)) apply(id, work);
  /** The mail rows sent with → Todoist. */
  const toTodoist = new Set();
  const pretend = (name, input) => {
    if (name.startsWith('work.')) {
      const repos = ['northwind/ledger', 'northwind/demo-ui', 'northwind/demo-cloned'].map(
        (repo) => ({
          repo,
          unavailable: repo.endsWith('cloned') ? 'Multiple local clones; resolve in Orca' : null,
        }),
      );
      const models = ['openai/gpt-6.2-sol', 'openai/gpt-6.2-astra'];
      // New work: no ticket, nothing in Notion; its workspace shows in My work.
      if (input.launch) {
        if (name === 'work.options')
          return {
            ok: true,
            repos,
            selected: null,
            existing: null,
            models,
            prompt:
              'What can you tell me about this repository and the work I describe below? Don’t change any files yet.\n\n',
          };
        const like = window.PREVIEW.show.items.find((i) => i.kind === 'workspace' && !i.goneAt);
        const work = {
          repo: input.repo,
          phase: 'done',
          workspace: `orca-workspaces:workspace:preview-new-${input.launch}`,
        };
        window.PREVIEW.show.items.push({
          ...like,
          id: work.workspace,
          title: input.name || 'cockpit-work-preview',
          data: {
            project: input.repo.split('/')[1],
            branch: `demo/${input.name || 'cockpit-work-preview'}`,
            workspaceKind: 'git',
            isMain: false,
            agents: [{ agentType: 'opencode', state: 'working' }],
            agentsReported: true,
          },
        });
        post('changed', {});
        return { ok: true, existing: work };
      }
      const ticket = window.PREVIEW.show.items.find((i) => i.id === input.id && i.kind === 'task');
      const existing = saved[input.id] ?? null;
      if (name === 'work.options')
        return {
          ok: true,
          repos,
          selected: ticket?.data.database === 'Ledger' ? repos[0].repo : null,
          existing,
          models,
          prompt:
            'Read the linked ticket. What work is needed in this repo, and what questions should we resolve before starting? Don’t change any files yet.',
        };
      if (!ticket || (!existing && !repos.some((r) => !r.unavailable && r.repo === input.repo)))
        return {
          ok: false,
          error: { code: 'preview', message: 'Choose an available preview repository.' },
        };
      const fail = !existing && new URLSearchParams(location.search).has('work-failure');
      const work = {
        repo: existing?.repo ?? input.repo,
        phase: fail ? 'notion' : 'done',
        workspace: `orca-workspaces:workspace:preview-${input.id}`,
      };
      saved[input.id] = work;
      sessionStorage.setItem(previewKey, JSON.stringify(saved));
      apply(input.id, work);
      post('changed', {});
      return fail
        ? {
            ok: false,
            error: {
              code: 'retry_notion',
              message:
                'Preview: your agent started, but Notion refused the update. Enable Update content and retry Notion only.',
            },
          }
        : { ok: true, existing: work };
    }
    if (name === 'cleanup.remove') {
      const ws = window.PREVIEW.show.items.find((i) => i.id === input.id);
      return {
        ok: true,
        removal: {
          workspaceId: input.id,
          title: ws ? ws.title : '?',
          state: 'removing',
          forced: input.force === true,
          canForce: false,
          message: null,
          at: new Date().toISOString(),
        },
      };
    }
    if (name === 'dashboard.pause') {
      window.PREVIEW.sync.pausedSince = input.paused ? new Date().toISOString() : null;
      setTimeout(() => post('changed', { at: new Date().toISOString() }), 0);
      return { ok: true, pausedSince: window.PREVIEW.sync.pausedSince };
    }
    if (name === 'ticket.move') {
      // Moved, with the remark a review move makes when Notion has no page for the pull request.
      const task = window.PREVIEW.show.items.find((i) => i.id === input.id && i.kind === 'task');
      const status = task?.data[input.to === 'review' ? 'reviewStatus' : 'doneStatus'];
      if (task && status) task.data.status = status;
      setTimeout(() => post('changed', {}), 0);
      const pr = task?.data.prs?.[0]?.id ?? 'northwind/atlas#1';
      return {
        ok: true,
        move: {
          outcome: 'moved',
          warning:
            input.to === 'review'
              ? `Its PR field was left empty: put the ticket’s ID in the title of ${pr}, or paste its link into the PR field in Notion.`
              : null,
        },
      };
    }
    if (name === 'ticket.add' || name === 'ticket.rename') {
      // Ties the ticket (or a new one) to the block, and puts its ID in the pull request's
      // title; `?title-failure` has GitHub refuse the title once.
      const items = window.PREVIEW.show.items;
      const failTitle = new URLSearchParams(location.search).has('title-failure');
      const rename = (task) => {
        const [repo, number] = (
          task.data.tie?.pr ? `${task.data.tie.pr.repo}#${task.data.tie.pr.number}` : ''
        ).split('#');
        const pr = items.find(
          (i) =>
            i.kind === 'pr_waiting' && i.data.repo === repo && i.data.number === Number(number),
        );
        if (pr && !pr.title.includes(task.data.taskId))
          pr.title = `${pr.title} (${task.data.taskId})`;
        return { outcome: 'added', id: task.data.taskId };
      };
      if (name === 'ticket.rename') {
        const task = items.find((i) => i.id === input.id);
        setTimeout(() => post('changed', {}), 0);
        return { ok: true, title: rename(task) };
      }
      let task = items.find((i) => i.id === input.ticket);
      if (input.mode === 'create') {
        const like = items.find((i) => i.kind === 'task' && i.data.database === input.board);
        task = {
          ...like,
          id: 'notion-tasks:task:00000000000040008000000000009999',
          title: input.title,
          state: 'to_do',
          url: 'https://www.notion.so/00000000000040008000000000009999',
          updatedAt: new Date().toISOString(),
          data: {
            ...like.data,
            database: input.board,
            status: 'Not started',
            taskId: 'LED-130',
            prs: [],
            startWork: undefined,
          },
        };
        items.push(task);
      }
      const [repo, number] = (input.pr ?? '').split('#');
      task.data.tie = {
        workspace: input.workspace,
        pr: input.pr ? { repo, number: Number(number) } : null,
      };
      if (input.start && task.state === 'to_do') {
        task.state = 'in_progress';
        task.data.status = 'In progress';
      }
      setTimeout(() => post('changed', {}), 0);
      const title = input.rename && !failTitle ? rename(task) : null;
      return {
        ok: true,
        ticket: task.id,
        tied: true,
        note: null,
        title,
        titleError:
          input.rename && failTitle
            ? 'Preview: GitHub did not answer. Check gh’s sign-in, then retry.'
            : null,
      };
    }
    if (name === 'action.run') {
      const action = window.PREVIEW.session.actions.find((a) => a.label === input.label);
      if (action?.kind === 'agent')
        return {
          ok: true,
          kind: 'agent',
          agent: 'seen',
          workspace: 'orca-workspaces:workspace:preview-main',
          warning: null,
        };
      const at = new Date();
      action.dispatched = {
        at: at.toISOString(),
        url: 'https://github.com/acme/widgets/actions/workflows/release.yml',
        sure: true,
        until: new Date(at.getTime() + 10 * 60_000).toISOString(),
      };
      return { ok: true, kind: 'workflow', dispatched: action.dispatched };
    }
    if (name === 'todoist.close') {
      // Closed: the task leaves the list.
      const items = window.PREVIEW.show.items;
      items.splice(
        items.findIndex((i) => i.id === input.id),
        1,
      );
      setTimeout(() => post('changed', {}), 0);
      return { ok: true, close: { outcome: 'closed' } };
    }
    if (name === 'todoist.chat')
      return { ok: true, chat: { bot: window.PREVIEW.session.taskChat } };
    if (name === 'review.prompt') return { ok: true, prompt: 'Review this (preview).' };
    if (name === 'mail.open') return { ok: true, opened: 'tab', note: null };
    if (name === 'mail.todoist') {
      // Sent once per mail, as the worker answers.
      const sent = !toTodoist.has(input.id);
      toTodoist.add(input.id);
      return { ok: true, sent, message: null, wake: sent ? { state: 'off' } : null };
    }
    if (name === 'link.open') return { ok: true, opened: 'orca', note: null };
    if (name === 'browser.open') return { ok: true, opened: 'http://127.0.0.1:4290/' };
    if (name === 'envs.scan') return window.PREVIEW_ENVS;
    if (name === 'envs.open') return { ok: true, opened: 'preview' };
    return { ok: false, error: { code: 'preview', message: 'not run in the preview' } };
  };
  window.orca = {
    plugin: {
      request: async (name, input) => {
        if (name === 'dashboard.load') return structuredClone(window.PREVIEW);
        const t = `p${++ticket}`;
        setTimeout(() => post('answer', { ticket: t, body: pretend(name, input) }), 300);
        return { pending: t };
      },
      on: (event, fn) => {
        listeners[event] = [...(listeners[event] ?? []), fn];
        return { dispose: () => undefined };
      },
    },
    host: { call: async () => ({ opened: false }) },
    on: () => ({ dispose: () => undefined }),
  };
})();
