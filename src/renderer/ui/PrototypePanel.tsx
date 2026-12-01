// The Prototype tab of the right panel: where the presentation starts and the interactions of the selected layer.
import { useState } from 'react'
import type { GNode, Reaction } from '@shared/types'
import { REACTION_EASINGS, REACTION_TRANSITIONS, REACTION_TRIGGERS } from '@shared/types'
import { editor as ed } from '../editor/editor'
import { isDirectional, reactionsOf, screenOf, screensOf, setReactions, startScreen } from '../editor/proto'
import { runAction } from './actions'
import { Icons } from './icons'
import { t } from './i18n'
import { Select } from './Select'

const TRIGGER_LABEL: Record<Reaction['trigger'], string> = { ON_CLICK: 'On click', ON_HOVER: 'Mouse enter', ON_PRESS: 'On press', AFTER_DELAY: 'After delay' }
const ACTION_LABEL: Record<Reaction['action'], string> = { NAVIGATE: 'Navigate to', BACK: 'Back', URL: 'Open link' }
const TRANSITION_LABEL: Record<NonNullable<Reaction['transition']>, string> = { INSTANT: 'Instant', DISSOLVE: 'Dissolve', MOVE_IN: 'Move in', MOVE_OUT: 'Move out', PUSH: 'Push', SLIDE_IN: 'Slide in', SLIDE_OUT: 'Slide out' }
const EASING_LABEL: Record<NonNullable<Reaction['easing']>, string> = { LINEAR: 'Linear', EASE_IN: 'Ease in', EASE_OUT: 'Ease out', EASE_IN_OUT: 'Ease in and out' }
const DIRECTIONS: [NonNullable<Reaction['direction']>, string, string][] = [
  ['LEFT', '←', 'Moves to the left'],
  ['RIGHT', '→', 'Moves to the right'],
  ['TOP', '↑', 'Moves up'],
  ['BOTTOM', '↓', 'Moves down']
]

/** a number that is written on Enter or when the field is left */
function Num({ value, onCommit, suffix }: { value: number; onCommit: (v: number) => void; suffix: string }) {
  const [text, setText] = useState<string | null>(null)
  return (
    <input
      value={text ?? value + suffix}
      spellCheck={false}
      onFocus={(e) => {
        setText(String(value))
        requestAnimationFrame(() => e.target.select())
      }}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        const v = parseFloat((text ?? '').replace(',', '.'))
        if (text !== null && Number.isFinite(v) && v >= 0 && v !== value) onCommit(v)
        setText(null)
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        if (e.key === 'Escape') (setText(null), (e.target as HTMLInputElement).blur())
      }}
    />
  )
}

const Field = ({ label, children, title }: { label: string; children: React.ReactNode; title?: string }) => (
  <div className="row" title={title}>
    <div className="field" style={{ flex: 1 }}>
      <span className="lbl" style={{ width: 74, flex: 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      {children}
    </div>
  </div>
)

function ReactionCard({ node, r, screens }: { node: GNode; r: Reaction; screens: { value: string; label: string }[] }) {
  const list = reactionsOf(node)
  const set = (patch: Partial<Reaction>) => setReactions(ed, node.id, list.map((x) => (x.id === r.id ? { ...x, ...patch } : x)))
  const remove = () => setReactions(ed, node.id, list.filter((x) => x.id !== r.id))
  const dest = r.destinationId && screens.some((s) => s.value === r.destinationId) ? r.destinationId : null
  const transition = r.transition ?? 'INSTANT'
  return (
    <div className="proto-card">
      <div className="row split">
        <span style={{ fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {t(TRIGGER_LABEL[r.trigger])} → {r.action === 'NAVIGATE' ? (dest ? screens.find((s) => s.value === dest)!.label : t('None')) : t(ACTION_LABEL[r.action])}
        </span>
        <button className="icon-btn" title={t('Remove')} onClick={remove}>
          <svg width="12" height="12" viewBox="0 0 12 12" stroke="currentColor">
            <path d="M2 6h8" />
          </svg>
        </button>
      </div>
      <Field label={t('Trigger')}>
        <Select<string> value={r.trigger} onChange={(v) => set({ trigger: v as Reaction['trigger'] })} options={REACTION_TRIGGERS.map((x) => ({ value: x, label: t(TRIGGER_LABEL[x]) }))} />
      </Field>
      {r.trigger === 'AFTER_DELAY' && (
        <Field label={t('Delay')} title={t('How long the screen is shown before this happens')}>
          <Num value={r.delay ?? 800} suffix="ms" onCommit={(v) => set({ delay: v })} />
        </Field>
      )}
      <Field label={t('Action')}>
        <Select<string> value={r.action} onChange={(v) => set({ action: v as Reaction['action'] })} options={(['NAVIGATE', 'BACK', 'URL'] as const).map((x) => ({ value: x, label: t(ACTION_LABEL[x]) }))} />
      </Field>
      {r.action === 'NAVIGATE' && (
        <Field label={t('Destination')}>
          <Select<string> searchable value={dest} placeholder={t('None')} onChange={(v) => set({ destinationId: v })} options={screens} />
        </Field>
      )}
      {r.action === 'URL' && (
        <Field label={t('Link')} title={t('Opens in the browser')}>
          <input
            defaultValue={r.url ?? ''}
            key={r.url ?? ''}
            placeholder="https://"
            spellCheck={false}
            onBlur={(e) => e.target.value !== (r.url ?? '') && set({ url: e.target.value.trim() })}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
            }}
          />
        </Field>
      )}
      {r.action !== 'URL' && (
        <>
          <Field label={t('Animation')}>
            <Select<string> value={transition} onChange={(v) => set({ transition: v as Reaction['transition'] })} options={REACTION_TRANSITIONS.map((x) => ({ value: x, label: t(TRANSITION_LABEL[x]) }))} />
          </Field>
          {isDirectional(transition) && (
            <div className="row split">
              <span className="muted">{t('Direction')}</span>
              <div className="seg">
                {DIRECTIONS.map(([d, glyph, title]) => (
                  <button key={d} title={t(title)} className={(r.direction ?? 'LEFT') === d ? 'on' : ''} onClick={() => set({ direction: d })}>
                    {glyph}
                  </button>
                ))}
              </div>
            </div>
          )}
          {transition !== 'INSTANT' && (
            <>
              <Field label={t('Easing')}>
                <Select<string> value={r.easing ?? 'EASE_OUT'} onChange={(v) => set({ easing: v as Reaction['easing'] })} options={REACTION_EASINGS.map((x) => ({ value: x, label: t(EASING_LABEL[x]) }))} />
              </Field>
              <Field label={t('Duration')}>
                <Num value={r.duration ?? 300} suffix="ms" onCommit={(v) => set({ duration: v })} />
              </Field>
            </>
          )}
        </>
      )}
    </div>
  )
}

export function PrototypePanel({ nodes }: { nodes: GNode[] }) {
  const all = screensOf(ed)
  const name = (id: string) => ed.nodes.get(id)?.name ?? ''
  const start = startScreen(ed)
  const one = nodes.length === 1 ? nodes[0] : null
  const own = one ? screenOf(ed, one.id) : null
  const flow = (
    <div className="section">
      <div className="section-title">{t('Flow')}</div>
      <Field label={t('Starts at')} title={t('The frame a presentation of this page starts from')}>
        <Select<string> searchable value={start} placeholder={t('None')} onChange={(v) => ed.updatePage(ed.page.id, { prototypeStartId: v })} options={all.map((id) => ({ value: id, label: name(id) }))} />
      </Field>
      <div className="row">
        <button className="btn" style={{ flex: 1 }} title="Ctrl+Alt+Enter" disabled={!all.length} onClick={() => runAction('present')}>
          ▶ {t('Present')}
        </button>
      </div>
    </div>
  )
  if (!one)
    return (
      <>
        {flow}
        <div className="section">
          <div className="row muted" style={{ whiteSpace: 'normal', lineHeight: 1.5 }}>
            {nodes.length ? t('Select one layer to set its interactions.') : t('Select a layer of a frame and drag the round handle on its right edge to another frame: a click on the layer will go there.')}
          </div>
        </div>
      </>
    )
  const list = reactionsOf(one)
  const options = all.filter((id) => id !== own).map((id) => ({ value: id, label: name(id) }))
  return (
    <>
      {flow}
      <div className="section">
        <div className="section-title">
          {t('Interactions')}
          {own && (
            <button className="icon-btn" title={t('Add interaction')} onClick={() => setReactions(ed, one.id, [...list, { trigger: 'ON_CLICK', action: 'NAVIGATE' }])}>
              {Icons.plus}
            </button>
          )}
        </div>
        {!own && <div className="row muted" style={{ whiteSpace: 'normal', lineHeight: 1.5 }}>{t('Only layers of a frame take part in a prototype.')}</div>}
        {own && !list.length && <div className="row muted" style={{ whiteSpace: 'normal', lineHeight: 1.5 }}>{t('No interactions yet. Press + or drag the handle on the canvas to a frame.')}</div>}
        {list.map((r) => (
          <ReactionCard key={r.id} node={one} r={r} screens={options} />
        ))}
      </div>
    </>
  )
}
