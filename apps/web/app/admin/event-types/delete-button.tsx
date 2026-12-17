'use client';

import { useState, useTransition } from 'react';
import { useToast } from '@/components/toast';
import { deleteEventTypeAction } from './actions';

/** The copy the button shows, passed down from the server page (i18n EN + ES). */
export interface DeleteButtonMessages {
  delete: string;
  cancel: string;
  deleted: string;
  failed: string;
}

/**
 * Two-step delete for one event row: personal events on the Events list, and
 * team events on the Events list and on the team page. Deleting a team's last
 * event is what lets the team itself be deleted (the API refuses a team that
 * still owns events).
 */
export function DeleteButton({ id, messages }: { id: string; messages: DeleteButtonMessages }) {
  const [pending, start] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const { success, error } = useToast();

  if (confirming) {
    return (
      <span className="flex flex-wrap items-center gap-tight text-sm">
        <button
          type="button"
          disabled={pending}
          onClick={() =>
            start(async () => {
              const r = await deleteEventTypeAction(id);
              setConfirming(false);
              if (r.ok) success(messages.deleted);
              // Always the translated copy: the API's message is English-only.
              else error(messages.failed);
            })
          }
          className="rounded-md border border-destructive px-inline py-tight text-destructive disabled:opacity-60"
        >
          {messages.delete}
        </button>
        <button type="button" onClick={() => setConfirming(false)} className="rounded-md border border-border px-inline py-tight">
          {messages.cancel}
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={() => setConfirming(true)}
      className="rounded-md border border-border px-field py-tight text-sm text-muted-foreground transition-transform active:scale-[0.97] hover:border-destructive hover:text-destructive"
    >
      {messages.delete}
    </button>
  );
}
