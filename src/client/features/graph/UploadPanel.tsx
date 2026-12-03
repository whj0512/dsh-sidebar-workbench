import { useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { GraphAction, GraphResult, GraphRun } from '../../../shared/graph-api.ts'
import ui from './GraphPanel.module.css'

type T = TranslateNS<'sidebarWorkbench'>
type Send = (action: GraphAction) => void

export function UploadTargetPicker({ t, runId, services, catalog, send, busy, reset }: {
  t: T; runId: string; services: NonNullable<GraphResult['uploadServices']>; catalog?: GraphResult['uploadCatalog'];
  send: Send; busy: boolean; reset: () => void
}) {
  const [serviceId, setServiceId] = useState('')
  const [destination, setDestination] = useState('')
  const current = catalog?.serviceId === serviceId ? catalog : undefined
  const selected = destination === 'create' ? !!current?.createName
    : current?.repositories.some(repository => repository.writable && 'repo:' + repository.id === destination)
  if (!services.length) {
    return (
      <p className={ui.statusBanner}>
        {t('graphUploadUnavailable')}
      </p>
    )
  }
  return (
    <section
      className={ui.card}
      aria-label={t('graphUploadTarget')}
    >
      <label className={ui.selectField}>
        <span>
          {t('graphUploadService')}
        </span>
        <select
          className={ui.select}
          value={serviceId}
          disabled={busy}
          onChange={event => {
            const id = event.target.value
            reset()
            setServiceId(id)
            setDestination('')
            if (id) send({ action: 'upload-repositories', serviceId: id })
          }}
        >
          <option value="">
            {t('graphUploadChooseService')}
          </option>
          {services.map(service => (
            <option
              key={service.id}
              value={service.id}
            >
              {service.label + ' · ' + service.address}
            </option>
          ))}
        </select>
      </label>
      {serviceId && !current && (
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => send({ action: 'upload-repositories', serviceId })}
        >
          {t(busy ? 'graphUploadLoadingRepositories' : 'graphUploadLoadRepositories')}
        </Button>
      )}
      {current && (
        <>
          <label className={ui.selectField}>
            <span>
              {t('graphUploadRepository')}
            </span>
            <select
              className={ui.select}
              value={destination}
              disabled={busy}
              onChange={event => {
                reset()
                setDestination(event.target.value)
              }}
            >
              <option value="">
                {t('graphUploadChooseRepository')}
              </option>
              {current.repositories.map(repository => (
                <option
                  key={repository.id}
                  value={'repo:' + repository.id}
                  disabled={!repository.writable}
                >
                  {repository.id + (repository.writable ? '' : ' · ' + t('graphUploadReadOnly'))}
                </option>
              ))}
              {current.createName && (
                <option value="create">
                  {t('graphUploadCreateOption') + ' · ' + current.createName}
                </option>
              )}
            </select>
          </label>
          {current.createProblem && (
            <p className={ui.statusBanner}>
              {t(current.createProblem === 'exists' ? 'graphUploadSameNameExists' : 'graphUploadInvalidName')}
            </p>
          )}
          <div className={ui.actions}>
            <Button
              variant="outline"
              disabled={busy || !selected}
              onClick={() => send({ action: 'upload-preview', runId, serviceId,
                destination: destination === 'create' ? { kind: 'create' } : { kind: 'existing', repository: destination.slice(5) } })}
            >
              {t('graphUploadPreview')}
            </Button>
          </div>
        </>
      )}
    </section>
  )
}

export function UploadConfirmation({ t, preview, send, cancel, busy }: {
  t: T; preview: NonNullable<GraphResult['uploadPreview']>; send: Send; cancel: () => void; busy: boolean
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const [allowMaterialization, setAllowMaterialization] = useState(false)
  useEffect(() => { heading.current?.focus() }, [])
  return (
    <section
      className={ui.confirmCard}
      aria-label={t('graphUploadConfirm')}
    >
      <h3
        ref={heading}
        tabIndex={-1}
      >
        {t('graphUploadConfirm')}
      </h3>
      <p style={{ overflowWrap: 'anywhere' }}>
        {preview.address + ' / ' + preview.repository}
      </p>
      {preview.materializes && (
        <label>
          <input
            type="checkbox"
            checked={allowMaterialization}
            disabled={busy}
            onChange={event => setAllowMaterialization(event.target.checked)}
          />
          {' '}
          {t('graphUploadAllowMaterialization')}
        </label>
      )}
      <div className={ui.actions}>
        <Button
          variant="outline"
          disabled={busy}
          onClick={cancel}
        >
          {t('graphUploadCancel')}
        </Button>
        <Button
          variant="primary"
          disabled={busy || (preview.materializes && !allowMaterialization)}
          onClick={() => send({ action: 'upload-confirm', runId: preview.sourceRunId, confirmation: preview.confirmation, allowMaterialization })}
        >
          {t(preview.create ? 'graphUploadCreateCommit' : 'graphUploadCommit')}
        </Button>
      </div>
    </section>
  )
}

export function uploadStatus(run: GraphRun) {
  if (run.state === 'succeeded') return 'graphUploadSucceeded'
  if (run.upload?.conforms === false && run.committed) return 'graphUploadValidationFailed'
  if (run.state === 'failed') return run.upload?.created ? 'graphUploadCreatedButFailed' : 'graphUploadFailed'
  if (run.state === 'unknown' && run.committed) return 'graphUploadVerificationPending'
  if (run.state === 'queued' || run.state === 'running') return 'graphUploading'
  return `graphState_${run.state}` as const
}

export function UploadReceipt({ t, run, send, reselect, busy }: {
  t: T; run: GraphRun; send: Send; reselect: (sourceRunId: string) => void; busy: boolean
}) {
  const data = run.upload
  if (!data) return null
  return (
    <section
      className={ui.card}
      aria-label={t('graphUpload')}
    >
      <h3>
        {t('graphUpload')}
      </h3>
      <p style={{ overflowWrap: 'anywhere' }}>
        {data.address + ' / ' + data.repository}
      </p>
      <p role="status">
        {t(uploadStatus(run))}
      </p>
      {data.problem && (
        <p className={ui.errorNotice}>
          {data.conflict ? t('graphUploadSameNameExists') : data.problem}
        </p>
      )}
      <div className={ui.actions}>
        {data.canCheck && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => send({ action: 'upload-check', runId: run.id })}
          >
            {t('graphUploadCheck')}
          </Button>
        )}
        {run.state === 'queued' && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => send({ action: 'cancel', runId: run.id })}
          >
            {t('graphUploadCancel')}
          </Button>
        )}
        {data.conflict && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => reselect(data.sourceRunId)}
          >
            {t('graphUploadChooseRepository')}
          </Button>
        )}
      </div>
    </section>
  )
}
