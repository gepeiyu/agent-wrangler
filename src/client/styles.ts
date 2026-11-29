const STYLE_ID = 'dsh-agent-wrangler/settings.css'

const CSS_TEXT = `
.daw-root {
  width: 100%;
  max-width: 860px;
  color: var(--dsw-alias-label-primary, #1f2328);
  display: flex;
  flex-direction: column;
  gap: 18px;
  font-size: 13px;
  line-height: 1.5;
  padding-bottom: 32px;
}
.daw-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
}
.daw-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
}
.daw-subtitle {
  margin: 4px 0 0;
  color: var(--dsw-alias-label-tertiary, #656d76);
  font-size: 13px;
}
.daw-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.daw-meta-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
}
.daw-code {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
}
.daw-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--dsw-alias-border-l2, #d0d7de);
  background: var(--dsw-alias-bg-layer-1, #f6f8fa);
}
.daw-badge[data-tone="ok"] {
  color: var(--dsw-alias-state-success-primary, #1a7f37);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f37) 40%, transparent);
}
.daw-badge[data-tone="warn"] {
  color: var(--dsw-alias-state-warning-primary, #9a6700);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #9a6700) 40%, transparent);
}
.daw-badge[data-tone="err"] {
  color: var(--dsw-alias-state-error-primary, #cf222e);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 40%, transparent);
}
.daw-card {
  border: 1px solid var(--dsw-alias-border-l2, #d0d7de);
  background: var(--dsw-alias-bg-layer-3, transparent);
  border-radius: 10px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.daw-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.daw-section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.daw-item {
  border: 1px solid var(--dsw-alias-border-l2, #d0d7de);
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.04));
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.daw-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.daw-grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 680px) {
  .daw-grid-2, .daw-grid-3 {
    grid-template-columns: minmax(0, 1fr);
  }
}
.daw-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.daw-label {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #57606a);
  font-weight: 500;
}
.daw-input, .daw-select, .daw-textarea {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l2, #d0d7de);
  background: var(--dsw-alias-bg-layer-2, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  border-radius: 6px;
  padding: 6px 9px;
  font: inherit;
  font-size: 12.5px;
}
.daw-textarea {
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  min-height: 68px;
  resize: vertical;
}
.daw-input:focus, .daw-select:focus, .daw-textarea:focus {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary, #0969da);
}
.daw-btn {
  border: 1px solid var(--dsw-alias-border-l2, #d0d7de);
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  border-radius: 6px;
  padding: 5px 11px;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.daw-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1));
}
.daw-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.daw-btn-primary {
  background: var(--dsw-alias-state-business-primary, #0969da);
  border-color: var(--dsw-alias-state-business-primary, #0969da);
  color: #ffffff;
}
.daw-btn-primary:hover:not(:disabled) {
  opacity: 0.9;
  background: var(--dsw-alias-state-business-primary, #0969da);
}
.daw-btn-danger {
  color: var(--dsw-alias-state-error-primary, #cf222e);
}
.daw-alert {
  border-radius: 8px;
  padding: 10px 12px;
  font-size: 12.5px;
  border: 1px solid var(--dsw-alias-border-l2, #d0d7de);
}
.daw-alert[data-tone="err"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #cf222e) 8%, transparent);
  color: var(--dsw-alias-state-error-primary, #cf222e);
}
.daw-alert[data-tone="warn"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #9a6700) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #9a6700) 8%, transparent);
  color: var(--dsw-alias-state-warning-primary, #9a6700);
}
.daw-alert[data-tone="ok"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f37) 45%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #1a7f37) 8%, transparent);
  color: var(--dsw-alias-state-success-primary, #1a7f37);
}
.daw-alert ul {
  margin: 6px 0 0;
  padding-left: 18px;
}
.daw-preview-box {
  margin: 0;
  padding: 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, #d0d7de);
  background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.05));
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}
.daw-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.daw-slot-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: #ffffff;
}
.daw-steps {
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}
`

export function ensureStylesInjected(): void {
  if (typeof document === 'undefined') return
  const selector = `style[data-plugin-css=${JSON.stringify(STYLE_ID)}]`
  if (document.querySelector(selector) !== null) return
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-agent-wrangler'
  tag.dataset.pluginCss = STYLE_ID
  tag.textContent = CSS_TEXT
  document.head.appendChild(tag)
}
