export default function ActionMenu({ label, children }) {
  return <details className="action-menu"
    onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.currentTarget.open = false; event.currentTarget.querySelector('summary').focus() }
    }}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false }}>
    <summary aria-label={label}>&#8943;</summary>
    <div className="action-menu-items">{children}</div>
  </details>
}
