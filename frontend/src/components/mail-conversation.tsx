import { useEffect, useId, useRef, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { MessagesSquare } from "lucide-react"
import { api } from "@/lib/api"
import type { ConversationMessage, MailConversation as Conversation } from "@/lib/types"
import { EmailContent } from "./email-content"
import { Button } from "./ui/button"

function ConversationBody({ pk }: { pk: number }) {
  const query = useQuery({
    queryKey: ["reader", pk, "conversation-body"],
    queryFn: ({ signal }) => api.reader(pk, signal, false),
    staleTime: 60_000,
  })
  if (query.isPending) return <p role="status">Opening message…</p>
  if (query.error) return <div role="alert">
    <p>Could not open this message.</p>
    <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>Try again</Button>
  </div>
  if (query.data.original_html) return <EmailContent html={query.data.original_html} />
  return <div className="email-body" dangerouslySetInnerHTML={{ __html: query.data.body_html }} />
}

function ConversationMail({ message, preload }: { message: ConversationMessage; preload: boolean }) {
  const body = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const load = preload || visible
  useEffect(() => {
    const target = body.current
    if (load || !target) return
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setVisible(true)
        observer.disconnect()
      }
    }, { root: target.closest(".reader-pane"), rootMargin: "280px 0px" })
    observer.observe(target)
    return () => observer.disconnect()
  }, [load])
  return <article className="mail-conversation-item">
    <header className="mail-conversation-byline">
      <span className="mail-conversation-copy"><strong>{message.sender}</strong><span>{message.subject}</span></span>
      <time dateTime={message.sent_at ?? undefined}>{message.date_display}</time>
    </header>
    <div className="mail-conversation-body" ref={body}>
      {load ? <ConversationBody pk={message.pk} /> : message.snippet && <p className="mail-conversation-preview">{message.snippet}</p>}
    </div>
  </article>
}

export function MailConversation({ conversation, current }: { conversation: Conversation; current: number }) {
  const headingId = useId()
  const items = [
    ...conversation.messages.filter(message => message.pk !== current).map(message => ({ key: `mail:${message.pk}`, date: message.sent_at, message })),
    ...conversation.sent.map(reply => ({ key: `sent:${reply.operation}`, date: reply.sent_at, reply })),
  ]
  if (!items.length) return null
  items.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
  const firstIncoming = items.findIndex(item => "message" in item)
  return <section className="mail-conversation" aria-labelledby={headingId}>
    <div className="mail-conversation-heading">
      <MessagesSquare size={16} aria-hidden="true" /><h3 id={headingId}>Conversation</h3>
      <span>{conversation.limited ? "Recent messages" : `${items.length + 1} messages`}</span>
    </div>
    <ol aria-label="Other messages in this conversation">{items.map((item, index) => <li key={item.key}>
      {"message" in item ? <ConversationMail message={item.message} preload={index === firstIncoming} /> : <article className="mail-conversation-item">
        <header className="mail-conversation-byline">
          <strong>Your reply</strong>
          <time dateTime={item.reply.sent_at ?? undefined}>{item.reply.date_display}</time>
        </header>
        <p className="mail-conversation-body mail-conversation-reply">{item.reply.body}</p>
      </article>}
    </li>)}</ol>
  </section>
}
