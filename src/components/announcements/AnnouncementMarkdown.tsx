import React from 'react'
import Markdown from 'react-markdown'

const elements = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'ul', 'ol', 'li', 'a']

function httpsOnly(value: string) {
  if (!/^https:\/\//i.test(value)) return ''
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : ''
  } catch {
    return ''
  }
}

export default function AnnouncementMarkdown({ body }: { body: string }) {
  return <div className="club-announcement-markdown">
    <Markdown skipHtml allowedElements={elements} urlTransform={httpsOnly} components={{
      a: ({ href, children }) => href
        ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
        : <React.Fragment>{children}</React.Fragment>,
    }}>{body}</Markdown>
  </div>
}
