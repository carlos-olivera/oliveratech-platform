import {
  orderStateLabelEs,
  WORKSPACE_SETUP_LABELS_ES,
  WORKSPACE_SETUP_NEXT_STEPS_ES,
} from '../domain/customer-copy.js';
import type { Order } from '../domain/model.js';
import { SETUP_NOT_READY, type WorkspaceSetup, workspaceSetupDone } from '../domain/workspace-setup.js';
import type { Repos } from '../ports/repositories.js';

/**
 * Customer-facing status of an `active` Workspace order whose admin setup is not finished
 * (docs/workspace-admin-setup.md). The order state keeps its internal meaning (paid and placed at the
 * reseller provider); what the customer reads must not say «activa» before the setup is `active` (admin account
 * created AND the domain records published). No setup row (flag off, other products, older orders) → unchanged.
 */
export function workspaceSetupLabelEs(s: Pick<WorkspaceSetup, 'status'> | null): string | null {
  if (!s) return null;
  if (SETUP_NOT_READY.includes(s.status)) return WORKSPACE_SETUP_LABELS_ES.in_setup;
  if (s.status === 'admin_created' || s.status === 'awaiting_domain_verification')
    return WORKSPACE_SETUP_LABELS_ES.awaiting_domain;
  return null;
}

/** Order state label for customers, with the setup label over `active` while the setup is not finished. */
export function customerOrderStateLabelEs(state: string, s: Pick<WorkspaceSetup, 'status'> | null): string {
  return (state === 'active' && workspaceSetupLabelEs(s)) || orderStateLabelEs(state);
}

/**
 * Extra fields of get_order_status: `active` is false until the setup is `active` (admin created and the DNS
 * records published), and `workspace_setup` tells the agent what to say (label, next steps once the account exists).
 */
export async function workspaceSetupStatusView(repos: Repos, order: Order): Promise<Record<string, unknown>> {
  const s = await repos.workspaceSetups.get(order.id);
  if (!s) return {};
  const notReady = SETUP_NOT_READY.includes(s.status);
  const awaitingDomain = s.status === 'admin_created' || s.status === 'awaiting_domain_verification';
  return {
    ...(workspaceSetupDone(s) ? {} : { active: false }),
    workspace_setup: {
      status: s.status,
      customer_status_es: workspaceSetupLabelEs(s) ?? orderStateLabelEs(order.state),
      next_steps_es: awaitingDomain ? WORKSPACE_SETUP_NEXT_STEPS_ES : [],
      note: notReady
        ? 'Paid; the Google Workspace account is being set up. Say it is «en configuración» and that we will ' +
          'e-mail the next steps to the contact e-mail; never say it is active and never promise a time.'
        : awaitingDomain
          ? 'The admin account exists but the domain records are not published yet: never say it is active. ' +
            'Explain next_steps_es (password link sent by Google to the contact e-mail, accept the agreement, TXT ' +
            'and MX records). Never ask for or mention a password value.'
          : 'Setup finished: the domain records were found.',
    },
  };
}
