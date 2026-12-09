import { Env } from '../types'
import { drizzle } from 'drizzle-orm/d1'
import { messages, emails, webhooks } from '../app/lib/schema'
import { eq, sql } from 'drizzle-orm'
import PostalMime from 'postal-mime'
import { WEBHOOK_CONFIG } from '../app/config/webhook'
import { EmailMessage } from '../app/lib/webhook'

type Database = ReturnType<typeof drizzle<{ messages: typeof messages, emails: typeof emails, webhooks: typeof webhooks }>>
type Mailbox = typeof emails.$inferSelect
type StoredMessage = typeof messages.$inferSelect

// Only storage decides the answer to the sender. Storage errors propagate on purpose: Cloudflare then
// answers with a temporary 4xx and the sender retries, instead of the message being accepted and lost.
const handleEmail = async (message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) => {
  const db = drizzle(env.DB, { schema: { messages, emails, webhooks } })

  const parsedMessage = await PostalMime.parse(message.raw)

  const targetEmail = await db.query.emails.findFirst({
    where: eq(sql`LOWER(${emails.address})`, message.to.toLowerCase())
  })

  if (!targetEmail) {
    console.warn(`No mailbox for ${message.to}, message discarded`)
    return
  }

  const savedMessage = await db.insert(messages).values({
    emailId: targetEmail.id,
    fromAddress: message.from,
    subject: parsedMessage.subject || '(无主题)',
    content: parsedMessage.text || '',
    html: parsedMessage.html || '',
    type: 'received',
  }).returning().get()

  console.log(`Stored message ${savedMessage.id} in mailbox ${targetEmail.id}`)

  ctx.waitUntil(notifyWebhook(db, targetEmail, savedMessage))
}

// Runs after the sender has its answer, so a slow or failing webhook can never make the sender retry
// and store the message twice. Failures are only logged.
const notifyWebhook = async (db: Database, mailbox: Mailbox, savedMessage: StoredMessage) => {
  try {
    const webhook = await db.query.webhooks.findFirst({
      where: eq(webhooks.userId, mailbox.userId!)
    })

    if (!webhook?.enabled) return

    const response = await fetch(webhook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Event': WEBHOOK_CONFIG.EVENTS.NEW_MESSAGE
      },
      body: JSON.stringify({
        emailId: mailbox.id,
        messageId: savedMessage.id,
        fromAddress: savedMessage.fromAddress,
        subject: savedMessage.subject,
        content: savedMessage.content,
        html: savedMessage.html,
        receivedAt: savedMessage.receivedAt.toISOString(),
        toAddress: mailbox.address
      } as EmailMessage)
    })

    if (!response.ok) {
      console.error(`Webhook for message ${savedMessage.id} answered ${response.status}`)
    }
  } catch (error) {
    console.error(`Failed to send webhook for message ${savedMessage.id}:`, error)
  }
}

const worker = {
  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleEmail(message, env, ctx)
  }
}

export default worker 