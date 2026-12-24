<!-- apps/web/src/lib/components/inbox/InboxAccessGroup.svelte -->
<script lang="ts">
  /**
   * Access requests, the Inbox's first group when any wait: an agent asked the workspace for access
   * to a repository. Each row says who wants what on which repository for how long, for which card,
   * when it was asked and by when to decide, the agent's reason, and everything the grant covers
   * behind a disclosure (every preview block, verbatim). Deny and Grant answer exactly the request
   * shown; Grant is off, and the row says why, when the preview was cut. A refusal stays on the row;
   * a decision shows its outcome, then the row leaves. Drawn with the Inbox's own group and row
   * classes, so every vibe styles it as it styles the other groups.
   */
  import { Button, Face, SectionHeader } from '@superjackfruitlabs/vibekit-ui';
  import { fade, flip, rise } from '@superjackfruitlabs/vibekit-ui/motion';
  import BoardChip from './BoardChip.svelte';
  import { ACCESS_DETAILS, ACCESS_GROUP_TITLE, ACCESS_GROUP_WHY, accessView, DENY, GRANT, PREVIEW_CUT } from './access-requests';
  import type { AccessRequests, AccessRow } from './access-requests.svelte';

  let { rows, access, n, boardName, nowMs }: {
    rows: AccessRow[];
    access: AccessRequests;
    /** The group's ordinal: first. */
    n: number;
    boardName: (boardId: string) => string;
    nowMs: number;
  } = $props();

  const views = $derived(rows.map((row) => ({ row, v: accessView(row.request, { id: row.boardId, name: boardName(row.boardId) }, nowMs) })));
  const total = $derived(rows.length);
  const requests = (k: number) => `${k} ${k === 1 ? 'request' : 'requests'}`;
</script>

<section class="ib-group ib-access" id="ib-g-access" aria-labelledby="ib-g-access-h">
  <div class="ib-group__h" id="ib-g-access-h"><SectionHeader {n} level={3} title={ACCESS_GROUP_TITLE} meta={requests(total)} /></div>
  <p class="ib-why">{ACCESS_GROUP_WHY}</p>
  <ul class="ib-rows">
    {#each views as { row, v } (v.id)}
      {@const busy = access.busy[v.id]}
      {@const outcome = access.outcome(v.id)}
      {@const error = access.errors[v.id]}
      <li class="ib-li" in:rise out:fade animate:flip>
        <article class="ib-row ib-row--access" data-access-row={v.id} aria-labelledby="ib-a-{v.id}">
          <span class="ib-row__face" aria-hidden="true">{#if v.agent}<Face id={v.agent} label={v.agent} mood="needs" size={32} />{/if}</span>
          <div class="ib-row__body">
            <h4 class="ib-row__t" id="ib-a-{v.id}">{v.headline}</h4>
            <p class="ib-row__meta">
              <BoardChip name={v.boardName} />
              {#if v.card}<span>Card {#if v.card.href}<a class="ib-access__card" href={v.card.href} target="_blank" rel="noopener noreferrer">{v.card.text}</a>{:else}“{v.card.text}”{/if}</span>{/if}
              {#if v.asked}<span>{v.asked}</span>{/if}
              {#if v.decideBy}<span>{v.decideBy}</span>{/if}
            </p>
            {#if v.reason}<p class="ib-access__reason"><span class="ib-access__k">Reason:</span> {v.reason}</p>{/if}
            {#if v.blocks.length > 0}
              <details class="ib-said">
                <summary class="ib-said__s">{ACCESS_DETAILS}</summary>
                <dl class="ib-access__dl">
                  {#each v.blocks as b, i (i)}
                    <dt>{b.label}</dt>
                    <dd>{#if b.href}<a href={b.href} target="_blank" rel="noopener noreferrer">{b.value}</a>{:else}{b.value}{/if}</dd>
                  {/each}
                </dl>
              </details>
            {/if}
            {#if !v.grantable && !outcome}<p class="ib-why" id="ib-a-{v.id}-cut">{PREVIEW_CUT}</p>{/if}
            {#if error}<p class="ib-row__refused" role="alert">{error}</p>{/if}
            {#if outcome}<p class="ib-access__outcome" role="status">{outcome}</p>{/if}
          </div>
          <div class="ib-row__act ib-access__acts">
            {#if !outcome}
              <Button variant="secondary" aria-label="{DENY}: {v.headline}" aria-disabled={busy ? 'true' : 'false'} onclick={() => void access.decide(row, 'deny')}>{busy === 'deny' ? 'Denying…' : DENY}</Button>
              <Button
                aria-label="{GRANT}: {v.headline}"
                aria-disabled={busy || !v.grantable ? 'true' : 'false'}
                aria-describedby={v.grantable ? undefined : `ib-a-${v.id}-cut`}
                onclick={() => { if (v.grantable) void access.decide(row, 'grant'); }}
              >{busy === 'grant' ? 'Granting…' : GRANT}</Button>
            {/if}
          </div>
        </article>
      </li>
    {/each}
  </ul>
</section>
