import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import worker from "./email-receiver"

// A D1 binding backed by bun:sqlite with the real migrations, so the worker runs its real queries.
// Statements matching `failWhen` reject the way D1 does when a query fails.
function createD1() {
  const sqlite = new Database(":memory:")
  const migrations = join(import.meta.dir, "../drizzle")
  for (const file of readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort()) {
    for (const statement of readFileSync(join(migrations, file), "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.exec(statement)
    }
  }
  sqlite.exec("PRAGMA foreign_keys = ON")

  const d1 = {
    failWhen: undefined as RegExp | undefined,
    prepare(query: string) {
      const execute = <T>(step: (statement: Statement) => T) =>
        d1.failWhen?.test(query)
          ? Promise.reject(new Error("D1_ERROR: simulated failure"))
          : Promise.resolve().then(() => step(sqlite.prepare(query)))
      const bound = (params: SQLQueryBindings[]) => ({
        run: () => execute((statement) => statement.run(...params)),
        all: () => execute((statement) => ({ results: statement.all(...params) })),
        raw: () => execute((statement) => statement.values(...params)),
        first: () => execute((statement) => statement.get(...params)),
      })
      return { ...bound([]), bind: (...params: SQLQueryBindings[]) => bound(params) }
    },
  }
  return { d1, sqlite }
}

function inboundMail(to: string, subject = "Your login code", text = "Your code is 482913") {
  const raw = [
    "From: Sender <sender@example.com>",
    `To: ${to}`,
    `Subject: ${subject}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    text,
  ].join("\r\n")
  return {
    from: "sender@example.com",
    to,
    raw: new Response(raw).body,
    rawSize: raw.length,
    headers: new Headers(),
    setReject: mock(() => {}),
    forward: mock(async () => {}),
    reply: mock(async () => {}),
  } as unknown as ForwardableEmailMessage
}

function setup() {
  const { d1, sqlite } = createD1()
  const env = { DB: d1 } as unknown as Env
  const background: Promise<unknown>[] = []
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => void background.push(promise),
    passThroughOnException: () => {},
  } as ExecutionContext

  const deliver = (mail: ForwardableEmailMessage) => worker.email(mail, env, ctx)
  const settleBackgroundWork = () => Promise.all(background)
  const addMailbox = (address: string, userId: string | null = null) => {
    const id = crypto.randomUUID()
    sqlite
      .prepare("INSERT INTO email (id, address, userId, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, address, userId, Date.now(), Date.now() + 3_600_000)
    return id
  }
  const addUserWithWebhook = () => {
    const userId = crypto.randomUUID()
    sqlite.prepare("INSERT INTO user (id, username) VALUES (?, ?)").run(userId, "owner")
    sqlite
      .prepare("INSERT INTO webhook (id, user_id, url, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)")
      .run(crypto.randomUUID(), userId, "https://hooks.example.com/mail", Date.now(), Date.now())
    return userId
  }
  const storedMessages = () =>
    sqlite.prepare("SELECT emailId, from_address, subject, content, type FROM message").all() as {
      emailId: string
      from_address: string
      subject: string
      content: string
      type: string
    }[]
  return { d1, deliver, settleBackgroundWork, addMailbox, addUserWithWebhook, storedMessages }
}

afterEach(() => {
  mock.restore()
})

describe("email receiver", () => {
  test("stores mail for an existing mailbox, matching the recipient case-insensitively", async () => {
    const { deliver, addMailbox, storedMessages } = setup()
    const mailboxId = addMailbox("Inbox@gwenworks.com")

    await deliver(inboundMail("inbox@GWENWORKS.com"))

    expect(storedMessages()).toEqual([
      {
        emailId: mailboxId,
        from_address: "sender@example.com",
        subject: "Your login code",
        content: "Your code is 482913\n",
        type: "received",
      },
    ])
  })

  test("discards mail for an unknown mailbox without failing the delivery", async () => {
    const { deliver, storedMessages } = setup()

    await deliver(inboundMail("nobody@gwenworks.com"))

    expect(storedMessages()).toEqual([])
  })

  test("fails the delivery when the message cannot be stored, so the sender retries", async () => {
    const { d1, deliver, addMailbox } = setup()
    addMailbox("inbox@gwenworks.com")
    d1.failWhen = /insert into "message"/i

    await expect(deliver(inboundMail("inbox@gwenworks.com"))).rejects.toThrow("D1_ERROR")
  })

  test("fails the delivery when the mailbox lookup fails, so the sender retries", async () => {
    const { d1, deliver, addMailbox } = setup()
    addMailbox("inbox@gwenworks.com")
    d1.failWhen = /from "email"/i

    await expect(deliver(inboundMail("inbox@gwenworks.com"))).rejects.toThrow("D1_ERROR")
  })

  test("acknowledges a stored message without waiting for the webhook", async () => {
    const { deliver, addMailbox, addUserWithWebhook, storedMessages } = setup()
    addMailbox("inbox@gwenworks.com", addUserWithWebhook())
    let webhookCalled!: () => void
    const called = new Promise<void>((resolve) => (webhookCalled = resolve))
    spyOn(globalThis, "fetch").mockImplementation(() => {
      webhookCalled()
      return new Promise<Response>(() => {})
    })

    await deliver(inboundMail("inbox@gwenworks.com"))
    await called

    expect(storedMessages()).toHaveLength(1)
  })

  test("keeps a stored message when the webhook lookup fails, so a retry cannot duplicate it", async () => {
    const { d1, deliver, settleBackgroundWork, addMailbox, addUserWithWebhook, storedMessages } = setup()
    addMailbox("inbox@gwenworks.com", addUserWithWebhook())
    d1.failWhen = /from "webhook"/i
    spyOn(console, "error").mockImplementation(() => {})

    await deliver(inboundMail("inbox@gwenworks.com"))
    await settleBackgroundWork()

    expect(storedMessages()).toHaveLength(1)
  })

  test("keeps a stored message when the webhook call fails, so a retry cannot duplicate it", async () => {
    const { deliver, settleBackgroundWork, addMailbox, addUserWithWebhook, storedMessages } = setup()
    addMailbox("inbox@gwenworks.com", addUserWithWebhook())
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("webhook endpoint down"))
    spyOn(console, "error").mockImplementation(() => {})

    await deliver(inboundMail("inbox@gwenworks.com"))
    await settleBackgroundWork()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(storedMessages()).toHaveLength(1)
  })

  test("logs a webhook that answers with an error status", async () => {
    const { deliver, settleBackgroundWork, addMailbox, addUserWithWebhook } = setup()
    addMailbox("inbox@gwenworks.com", addUserWithWebhook())
    spyOn(globalThis, "fetch").mockResolvedValue(new Response("unavailable", { status: 503 }))
    const errors = spyOn(console, "error").mockImplementation(() => {})

    await deliver(inboundMail("inbox@gwenworks.com"))
    await settleBackgroundWork()

    expect(errors).toHaveBeenCalledTimes(1)
    expect(String(errors.mock.calls[0][0])).toContain("503")
  })

  test("keeps the subject and body of a message out of the logs", async () => {
    const { deliver, addMailbox } = setup()
    addMailbox("inbox@gwenworks.com")
    const logged: string[] = []
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "))
      })
    }

    await deliver(inboundMail("inbox@gwenworks.com", "Code 771205", "Body secret 993311"))

    expect(logged.join("\n")).not.toContain("771205")
    expect(logged.join("\n")).not.toContain("993311")
  })
})
