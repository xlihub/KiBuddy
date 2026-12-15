import { Button, Input, Typography } from '@arco-design/web-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { KigoAccountState, KigoAction } from '@/common/types/platform/kiBuddyAuth';
import { getKiBuddyRendererRuntime } from '@renderer/services/runtime/kiBuddyRuntime';

const KigoAccount: React.FC = () => {
  const { t } = useTranslation();
  const api = getKiBuddyRendererRuntime()?.authApi;
  const sequence = useRef(0);
  const [state, setState] = useState<KigoAccountState>();
  const [pending, setPending] = useState<KigoAction['action']>();
  const [failed, setFailed] = useState(false);
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);

  const submit = useCallback(
    async (request: KigoAction) => {
      if (!api?.kigo) return;
      const id = ++sequence.current;
      setFailed(false);
      setPending(request.action);
      setCode('');
      try {
        const result = await api.kigo(request);
        if (id !== sequence.current) return;
        setState(result);
        if (result.message === 'sent' || result.message === 'reused') setSent(true);
        if ((result.status !== 'unlinked' && result.status !== 'expired') || request.action === 'unlink') {
          setEmail('');
          setSent(false);
        }
      } catch {
        if (id === sequence.current) setFailed(true);
      } finally {
        if (id === sequence.current) setPending(undefined);
      }
    },
    [api]
  );

  useEffect(() => {
    const refresh = (): void => void submit({ action: 'status' });
    const unsubscribe = api?.onKigoChange?.(refresh);
    refresh();
    return () => {
      sequence.current++;
      unsubscribe?.();
    };
  }, [api, submit]);

  if (!api?.kigo) return null;

  const address = email.trim();
  const validEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address);
  const issue = failed ? 'unavailable' : state?.message;
  const busy = Boolean(pending);
  const linkable = state?.status === 'unlinked' || state?.status === 'expired';
  const retry = state?.status === 'storage' || state?.status === 'paused';

  return (
    <section className='bg-2 rd-20px p-20px md:p-24px flex flex-col gap-12px'>
      <div className='flex flex-wrap items-center justify-between gap-12px'>
        <div className='min-w-0 flex flex-col gap-4px'>
          <h3 className='m-0 text-15px leading-22px font-600 text-t-primary'>{t('login.kiBuddy.kigo.title')}</h3>
          {state?.email && <span className='break-words text-14px text-t-primary'>{state.email}</span>}
          {state?.origin && <span className='break-words text-12px text-t-tertiary'>{state.origin}</span>}
        </div>
        <div className='flex gap-8px'>
          {(retry || failed) && (
            <Button
              disabled={busy}
              onClick={() =>
                void submit(retry && state ? { action: 'retry', revision: state.revision } : { action: 'status' })
              }
            >
              {t('common.retry')}
            </Button>
          )}
          {state && (state.status === 'linked' || retry) && (
            <Button
              status='danger'
              disabled={busy}
              loading={pending === 'unlink'}
              onClick={() => void submit({ action: 'unlink', revision: state.revision })}
            >
              {t('login.kiBuddy.kigo.unlink')}
            </Button>
          )}
        </div>
      </div>
      <Typography.Text type={retry || state?.status === 'expired' ? 'warning' : 'secondary'}>
        {state ? t(`login.kiBuddy.kigo.${state.status}`) : !failed && t('common.loading')}
      </Typography.Text>
      {state && linkable && (
        <div className='flex flex-col gap-12px max-w-480px'>
          <div className='flex gap-8px'>
            <Input
              type='email'
              autoComplete='off'
              maxLength={255}
              aria-label={t('login.kiBuddy.kigo.email')}
              placeholder={t('login.kiBuddy.kigo.email')}
              value={email}
              disabled={busy}
              onChange={(value) => {
                setSent(false);
                setCode('');
                setEmail(value);
                setState({ ...state, message: undefined });
              }}
            />
            <Button
              className='shrink-0'
              disabled={!validEmail || busy}
              loading={pending === 'send'}
              onClick={() => void submit({ action: 'send', revision: state.revision, email: address })}
            >
              {t('login.kiBuddy.kigo.send')}
            </Button>
          </div>
          {sent && (
            <div className='flex gap-8px'>
              <Input
                type='password'
                autoComplete='one-time-code'
                inputMode='numeric'
                maxLength={6}
                aria-label={t('login.kiBuddy.kigo.code')}
                placeholder={t('login.kiBuddy.kigo.code')}
                value={code}
                disabled={busy}
                onChange={(value) => setCode(value.replace(/\D/g, ''))}
              />
              <Button
                className='shrink-0'
                type='primary'
                disabled={code.length !== 6 || busy}
                loading={pending === 'verify'}
                onClick={() => void submit({ action: 'verify', revision: state.revision, email: address, code })}
              >
                {t('login.kiBuddy.kigo.verify')}
              </Button>
            </div>
          )}
        </div>
      )}
      {issue && (
        <div role='status' className={issue === 'sent' || issue === 'reused' ? 'text-t-secondary' : 'text-danger'}>
          {t(`login.kiBuddy.kigo.${issue}`)}
        </div>
      )}
    </section>
  );
};

export default KigoAccount;
