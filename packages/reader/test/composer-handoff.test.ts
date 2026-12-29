// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_DISPLAY } from "../src/display.js";
import type { ShellInput } from "../src/input.js";
import { App } from "../src/shell/App.js";

/**
 * Sending a highlighted comment to the author's agent from the new-thread
 * composer (#225, §11.5): only an explicit choice in the @ picker starts a
 * handoff, and a failed handoff keeps the saved comment with a retry.
 */

const PAGE = "pg_7f3k2m9qx0ab";
const NEW = "cm_6f0h3v8w1y5z";
const alice = { handle: "alice", display_name: "Alice" };
const base = { reactions: [], created_at: 1_766_000_000_000, edited_at: null, deleted: false };
const anchor = { type: "text", quote: { exact: "p99 latency dropped by 18%" } };

const input: ShellInput = {
  page: { id: PAGE, title: "Report", address: "awiki://alice/q4", visibility: "internal" },
  version: { id: "v_bbbbbbbbbbbb", number: 4, created_at: 1_766_000_000_000, author: alice },
  content_url: "https://content.example.net/c/pass/index.html",
  display: DEFAULT_DISPLAY,
  share: null,
  viewer: { me: alice, can_comment: true, can_edit: true, can_manage: true },
};

type Call = { method: string; path: string; body: unknown };
type Answer = { status: number; body: unknown };

/** A server with one page's threads; `handoffAnswers` are given out in order, then 201. */
function fakeServer(handoffAnswers: Answer[] = []) {
  const calls: Call[] = [];
  const threads: Record<string, unknown>[] = [];
  const handoff = (state = "pending") => ({
    id: "ho_4m8p2x6k9q3t",
    state,
    target: { user: alice, session: null },
    agent_note: null,
    result_version: null,
    updated_at: 1,
  });
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url.startsWith("/api/v1/notifications"))
      return new Response(JSON.stringify({ items: [], next_cursor: null, unread: 0 }));
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const path = url.replace("/api/v1", "");
    if (method !== "GET") calls.push({ method, path, body });
    const json = (status: number, data: unknown) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (method === "GET") return json(200, { items: threads, next_cursor: null });
    if (path === `/pages/${PAGE}/comments`) {
      const made = {
        ...base,
        id: NEW,
        thread_id: NEW,
        parent_id: null,
        author: alice,
        body: body.body,
        anchor: body.anchor ?? { type: "page" },
        state: "open",
        resolved: null,
        replies: [],
        handoff: null,
      };
      threads.push(made);
      return json(201, made);
    }
    const ho = /^\/comments\/(cm_[0-9a-z]{12})\/handoffs$/.exec(path);
    if (ho) {
      const next = handoffAnswers.shift();
      const t = threads.find((x) => x.id === ho[1]);
      if (next) {
        if (next.status === 409 && t) t.handoff = handoff("claimed");
        return json(next.status, next.body);
      }
      if (t) t.handoff = handoff();
      return json(201, handoff());
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  return { calls, threads };
}

const realFetch = globalThis.fetch;
const roots: HTMLElement[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const root of roots.splice(0)) {
    render(null, root);
    root.remove();
  }
});

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

async function mount(i: ShellInput = input) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  roots.push(root);
  act(() => render(h(App, { input: i }), root));
  await flush();
  const iframe = root.querySelector("iframe") as HTMLIFrameElement;
  const frameWin = { postMessage: () => {} };
  Object.defineProperty(iframe, "contentWindow", { value: frameWin });
  const fromPage = (data: Record<string, unknown>) => {
    const ev = new Event("message");
    Object.assign(ev, { data: { awiki: 1, ...data }, source: frameWin });
    act(() => {
      window.dispatchEvent(ev);
    });
  };
  /** Selects the passage in the page and opens the composer on it. */
  const select = () => {
    fromPage({ type: "selection", anchor, rect: { x: 10, y: 40, w: 80, h: 16 } });
    act(() => (root.querySelector(".awiki-select-comment") as HTMLButtonElement).click());
    return root.querySelector(".awiki-draft") as HTMLElement;
  };
  return { root, fromPage, select };
}

const buttons = (el: Element) => [...el.querySelectorAll("button")];
const byText = (el: Element, text: string | RegExp) =>
  buttons(el).find((b) =>
    typeof text === "string" ? b.textContent === text : text.test(b.textContent ?? ""),
  );
const picker = (el: Element) =>
  el.querySelector("button[aria-haspopup=menu]") as HTMLButtonElement | null;
const submitLabel = (el: Element) => el.querySelector("button[type=submit]")?.textContent;

function type(draft: HTMLElement, text: string) {
  const area = draft.querySelector("textarea") as HTMLTextAreaElement;
  act(() => {
    area.value = text;
    area.dispatchEvent(new Event("input"));
  });
}

async function send(draft: HTMLElement) {
  act(() => (draft.querySelector("form") as HTMLFormElement).requestSubmit());
  await flush();
  await flush();
}

function chooseAgent(draft: HTMLElement) {
  act(() => picker(draft)?.click());
  const item = draft.querySelector("[role=menuitem]") as HTMLButtonElement;
  act(() => item.click());
}

describe("sending a highlighted comment to the author's agent (#225)", () => {
  it("starts a handoff only from an explicit choice, never from typed @Agent", async () => {
    const server = fakeServer();
    const { select } = await mount();
    const draft = select();
    expect(picker(draft)).not.toBeNull();
    expect(draft.querySelector(".awiki-recipient")).toBeNull();
    expect(submitLabel(draft)).toBe("Comment");
    type(draft, "@Agent please fix this. @alice too.");
    await send(draft);
    expect(server.calls.map((c) => c.path)).toEqual([`/pages/${PAGE}/comments`]);
    expect(server.calls[0]?.body).toEqual({
      body: "@Agent please fix this. @alice too.",
      version: "4",
      anchor,
    });
  });

  it("shows the recipient and quote before sending, can be removed, and sends one of each", async () => {
    const server = fakeServer();
    const { root, select } = await mount();
    const draft = select();
    const at = picker(draft) as HTMLButtonElement;
    expect(at.getAttribute("aria-expanded")).toBe("false");
    act(() => at.click());
    expect(at.getAttribute("aria-expanded")).toBe("true");
    const item = draft.querySelector("[role=menu] [role=menuitem]") as HTMLButtonElement;
    expect(item.textContent).toContain("Author's agent");
    expect(document.activeElement).toBe(item);
    // Escape closes the menu (not the draft) and goes back to the @ button.
    act(() => {
      item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(draft.querySelector("[role=menu]")).toBeNull();
    expect(root.querySelector(".awiki-draft")).not.toBeNull();
    expect(document.activeElement).toBe(at);
    expect(server.calls).toHaveLength(0);

    chooseAgent(draft);
    const chip = draft.querySelector(".awiki-recipient") as HTMLElement;
    expect(chip.textContent).toContain("To Author's agent, with “p99 latency dropped by 18%”");
    expect(submitLabel(draft)).toBe("Comment and send to author's agent");
    expect(picker(draft)).toBeNull();
    act(() => (chip.querySelector('button[aria-label^="Don\'t send"]') as HTMLElement).click());
    expect(draft.querySelector(".awiki-recipient")).toBeNull();
    expect(submitLabel(draft)).toBe("Comment");

    chooseAgent(draft);
    type(draft, "Is this p95 or p99?");
    expect(server.calls).toHaveLength(0);
    await send(draft);
    expect(server.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST /pages/${PAGE}/comments`,
      `POST /comments/${NEW}/handoffs`,
    ]);
    expect(server.calls[1]?.body).toEqual({});
    expect(root.querySelector(".awiki-draft")).toBeNull();
    const card = root.querySelector(".awiki-thread.active") as HTMLElement;
    expect(card.querySelector(".awiki-comment-body")?.textContent).toBe("Is this p95 or p99?");
    expect(card.querySelector(".awiki-handoff")?.textContent).toContain("Handed to @alice's agent");
    expect(card.querySelector(".awiki-handoff-trouble")).toBeNull();
    // The existing thread button stays, and is gone while a handoff is open.
    expect(byText(card, "Hand to author's agent")).toBeUndefined();
  });

  it("is not offered without edit access, in local review, or by messages from the page", async () => {
    fakeServer();
    const commenter = { ...input, viewer: { ...input.viewer, can_edit: false } };
    const c = await mount(commenter);
    expect(picker(c.select())).toBeNull();

    const local = await mount({ ...input, local: { file: "draft.html" } });
    expect(picker(local.select())).toBeNull();

    // D11: the page can't pick a recipient, open the picker or send anything.
    const server = fakeServer();
    const m = await mount();
    const draft = m.select();
    for (const type of ["handoff", "mention", "recipient", "submit", "key"])
      m.fromPage({ type, to: "agent", key: "Enter" });
    expect(draft.querySelector(".awiki-recipient")).toBeNull();
    expect(draft.querySelector("[role=menu]")).toBeNull();
    expect(server.calls).toHaveLength(0);
  });

  it("keeps the saved comment when the handoff fails and retries only the handoff", async () => {
    const server = fakeServer([
      { status: 503, body: { error: { code: "unavailable", message: "Try again soon." } } },
    ]);
    const { root, select } = await mount();
    const draft = select();
    chooseAgent(draft);
    type(draft, "Is this p95 or p99?");
    await send(draft);
    expect(root.querySelector(".awiki-draft")).toBeNull();
    const card = () => root.querySelector(".awiki-thread.active") as HTMLElement;
    expect(card().querySelector(".awiki-comment-body")?.textContent).toBe("Is this p95 or p99?");
    expect(card().querySelector(".awiki-handoff-trouble")?.textContent).toContain(
      "Your comment is saved, but it wasn't sent to the author's agent: Try again soon.",
    );
    expect(card().querySelector(".awiki-handoff")).toBeNull();
    // One way to try again: the retry, not the thread button as well.
    expect(byText(card(), "Hand to author's agent")).toBeUndefined();
    act(() => byText(card(), "Retry sending to author's agent")?.click());
    await flush();
    await flush();
    expect(server.calls.map((c) => c.path)).toEqual([
      `/pages/${PAGE}/comments`,
      `/comments/${NEW}/handoffs`,
      `/comments/${NEW}/handoffs`,
    ]);
    expect(server.threads).toHaveLength(1);
    expect(card().querySelector(".awiki-handoff-trouble")).toBeNull();
    expect(card().querySelector(".awiki-handoff")?.textContent).toContain(
      "Handed to @alice's agent",
    );
  });

  it("shows the open handoff a thread already has instead of an error", async () => {
    const server = fakeServer([
      {
        status: 409,
        body: {
          error: {
            code: "conflict",
            message: `Thread ${NEW} already has ho_4m8p2x6k9q3t (claimed).`,
            details: {
              reason: "handoff_open",
              handoff: { id: "ho_4m8p2x6k9q3t", state: "claimed" },
            },
          },
        },
      },
    ]);
    const { root, select } = await mount();
    const draft = select();
    chooseAgent(draft);
    type(draft, "Again?");
    await send(draft);
    const card = root.querySelector(".awiki-thread.active") as HTMLElement;
    expect(card.querySelector(".awiki-handoff-trouble")).toBeNull();
    expect(card.querySelector(".awiki-handoff")?.textContent).toContain("picked this up");
    expect(server.calls.filter((c) => c.path.endsWith("/comments"))).toHaveLength(1);
  });

  it("says the comment is saved and offers no retry after access to hand off is lost", async () => {
    const server = fakeServer([
      {
        status: 403,
        body: {
          error: { code: "forbidden", message: "You need edit access.", details: { need: "edit" } },
        },
      },
    ]);
    const { root, select } = await mount();
    const draft = select();
    chooseAgent(draft);
    type(draft, "Fix it");
    await send(draft);
    const card = root.querySelector(".awiki-thread.active") as HTMLElement;
    expect(card.querySelector(".awiki-comment-body")?.textContent).toBe("Fix it");
    expect(card.querySelector(".awiki-handoff-trouble")?.textContent).toContain(
      "Your comment is saved, but you can no longer send it to the author's agent: You need edit access.",
    );
    expect(byText(card, /Retry/)).toBeUndefined();
    expect(server.calls).toHaveLength(2);
  });

  it("leaves the draft and sends no handoff when the comment itself fails", async () => {
    const server = fakeServer();
    const failing = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if ((init.method ?? "GET") === "POST" && url.endsWith("/comments")) {
        server.calls.push({ method: "POST", path: url, body: null });
        return new Response(
          JSON.stringify({ error: { code: "forbidden", message: "You can't comment here." } }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      return failing(url, init);
    }) as typeof fetch;
    const { root, select } = await mount();
    const draft = select();
    chooseAgent(draft);
    type(draft, "Fix it");
    await send(draft);
    expect(root.querySelector(".awiki-draft .awiki-c-error")?.textContent).toBe(
      "You can't comment here.",
    );
    expect(root.querySelector(".awiki-draft .awiki-recipient")).not.toBeNull();
    expect(server.calls).toHaveLength(1);
  });

  it("links a finished handoff to the version the agent published", async () => {
    const server = fakeServer();
    server.threads.push({
      ...base,
      id: NEW,
      thread_id: NEW,
      parent_id: null,
      author: alice,
      body: "p95?",
      anchor,
      state: "resolved",
      resolved: { by: alice, note: null, at: 1 },
      replies: [],
      handoff: {
        id: "ho_4m8p2x6k9q3t",
        state: "done",
        target: { user: alice, session: null },
        agent_note: null,
        result_version: { id: "v_cccccccccccc", number: 5 },
        updated_at: 2,
      },
    });
    const { root } = await mount();
    act(() => (root.querySelector(".awiki-comments-toggle") as HTMLButtonElement).click());
    act(() => (root.querySelector("[role=tab]:nth-child(2)") as HTMLButtonElement).click());
    const row = root.querySelector(".awiki-handoff.done") as HTMLElement;
    expect(row.textContent).toBe("Fixed in v5.");
    expect(row.querySelector("a")?.getAttribute("href")).toBe(`/p/${PAGE}@5`);
  });
});
