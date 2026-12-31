import {
  type Db,
  getBotAccountsByIds,
  getContextToken,
  getProactiveDayCount,
  incrProactiveDayCount,
  markPeerProactive,
  releaseProactiveLock,
  tryAcquireProactiveLock,
  writeAudit,
  type Peer,
  K,
} from "@wechat-ai/db";
import {
  isProactiveEligible,
  mergeBotProactiveConfig,
  type ChatService,
  type ReplyPart,
} from "@wechat-ai/core";
import type { ILinkClient } from "@wechat-ai/ilink";

export interface ProactiveSchedulerOptions {
  db: Db;
  chat: ChatService;
  /** Global hard switch */
  globalEnabled: boolean;
  defaultIdleHours: number;
  defaultMinIntervalHours: number;
  defaultMaxPerDay: number;
  defaultQuietHours: string;
  scanIntervalSec: number;
  maxPerScan: number;
  lockTtlSec: number;
  attemptCooldownHours: number;
  log?: (msg: string, extra?: unknown) => void;
  /** Bots this process currently long-polls (has live ILinkClient). */
  getLocalBotIds: () => string[];
  getClient: (botId: string) => ILinkClient | undefined;
  /** Serialize send with inbound reply chain for the same peer. */
  runOnPeerChain: (
    botId: string,
    peerId: string,
    fn: () => Promise<void>,
  ) => Promise<void>;
  sendParts: (
    client: ILinkClient,
    peerId: string,
    contextToken: string,
    parts: ReplyPart[],
    ownerUserId: string,
  ) => Promise<void>;
}

/**
 * Periodic scan: idle peers with proactive enabled get an LLM-generated nudge.
 */
export class ProactiveScheduler {
  private stopped = true;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private gen = 0;

  constructor(private opts: ProactiveSchedulerOptions) {}

  applyRuntimeOptions(patch: Partial<ProactiveSchedulerOptions>): void {
    const wasEnabled = this.opts.globalEnabled;
    Object.assign(this.opts, patch);
    if (patch.globalEnabled === undefined) return;
    if (!wasEnabled && this.opts.globalEnabled) {
      this.stop();
      this.start();
    } else if (wasEnabled && !this.opts.globalEnabled) {
      this.stop();
    }
  }

  isRunning(): boolean {
    return !this.stopped;
  }

  start(): void {
    if (!this.opts.globalEnabled) {
      this.opts.log?.(
        "[proactive] disabled (PROACTIVE_ENABLED=false); scheduler not started",
      );
      return;
    }
    this.stopped = false;
    this.opts.log?.(
      `[proactive] scheduler start interval=${this.opts.scanIntervalSec}s ` +
        `maxPerScan=${this.opts.maxPerScan}`,
    );
    this.scheduleNext(2_000, this.gen);
  }

  stop(): void {
    this.stopped = true;
    this.gen++;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(ms: number, gen: number): void {
    if (this.stopped || gen !== this.gen) return;
    this.timer = setTimeout(() => {
      if (gen !== this.gen) return;
      void this.tick()
        .catch((err) => {
          this.opts.log?.(
            `[proactive] tick error: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        })
        .finally(() => {
          this.scheduleNext(this.opts.scanIntervalSec * 1000, gen);
        });
    }, ms);
  }

  /** Exposed for tests / manual trigger */
  async tick(): Promise<{ sent: number; skipped: number; considered: number }> {
    if (this.stopped || !this.opts.globalEnabled) {
      return { sent: 0, skipped: 0, considered: 0 };
    }
    if (this.running) {
      return { sent: 0, skipped: 0, considered: 0 };
    }
    this.running = true;
    let sent = 0;
    let skipped = 0;
    let considered = 0;
    try {
      const botIds = this.opts.getLocalBotIds();
      if (!botIds.length) return { sent, skipped, considered };

      const budget = Math.max(1, this.opts.maxPerScan);
      const botMap = await getBotAccountsByIds(this.opts.db, botIds);
      const activeBots = botIds
        .map((id) => ({ id, bot: botMap.get(id), client: this.opts.getClient(id) }))
        .filter((x) => x.bot && x.bot.status === "active" && x.client)
        .map((x) => ({
          botId: x.id,
          bot: x.bot!,
          client: x.client!,
          cfg: mergeBotProactiveConfig(x.bot!, {
            idleHours: this.opts.defaultIdleHours,
            minIntervalHours: this.opts.defaultMinIntervalHours,
            maxPerDay: this.opts.defaultMaxPerDay,
            quietHours: this.opts.defaultQuietHours,
          }),
        }))
        .filter((x) => x.cfg.enabled);

      if (!activeBots.length) return { sent, skipped, considered };

      // Batch SMEMBERS across all active bots in one pipeline
      const smPipe = this.opts.db.redis.pipeline();
      for (const b of activeBots) {
        smPipe.smembers(K.proactivePeersByBot(b.botId));
      }
      const smRes = (await smPipe.exec()) ?? [];

      for (let bi = 0; bi < activeBots.length; bi++) {
        if (this.stopped || sent >= budget) break;
        const { botId, bot, client, cfg } = activeBots[bi]!;
        const peerIds = (
          Array.isArray(smRes[bi]?.[1]) ? (smRes[bi]![1] as string[]) : []
        ).filter(Boolean);
        if (!peerIds.length) continue;

        const peers = await this.opts.db.mgetJson<Peer>(
          peerIds.map((pid) => K.peer(botId, pid)),
        );

        for (let pi = 0; pi < peerIds.length; pi++) {
          if (this.stopped || sent >= budget) break;
          const peerId = peerIds[pi]!;
          const peer = peers[pi];
          considered++;
          if (!peer) continue;

          const [contextToken, dayCount] = await Promise.all([
            getContextToken(this.opts.db, botId, peerId),
            getProactiveDayCount(this.opts.db, botId, peerId),
          ]);

          const elig = isProactiveEligible({
            botStatus: bot.status,
            botProactiveEnabled: cfg.enabled ? 1 : 0,
            peerApproved: peer.approved,
            peerProactiveEnabled: peer.proactive_enabled,
            hasContextToken: Boolean(contextToken),
            lastActivityAt: peer.last_activity_at,
            peerCreatedAt: peer.created_at,
            lastProactiveAt: peer.last_proactive_at,
            lastProactiveAttemptAt: peer.last_proactive_attempt_at,
            dayCount,
            idleHours: cfg.idleHours,
            minIntervalHours: cfg.minIntervalHours,
            maxPerDay: cfg.maxPerDay,
            quietHours: cfg.quietHours,
            attemptCooldownHours: this.opts.attemptCooldownHours,
          });

          if (!elig.ok) {
            skipped++;
            continue;
          }

          const locked = await tryAcquireProactiveLock(
            this.opts.db,
            botId,
            peerId,
            this.opts.lockTtlSec,
          );
          if (!locked) {
            this.opts.log?.(
              `[proactive] bot=${botId} peer=${peerId} action=lock_miss`,
            );
            skipped++;
            continue;
          }

          try {
            await this.opts.runOnPeerChain(botId, peerId, async () => {
              // Re-read peer and context token inside peer chain to avoid
              // nudging a user who just replied while waiting for the lock.
              const [freshPeer, tok] = await Promise.all([
                this.opts.db.getJson<Peer>(K.peer(botId, peerId)),
                getContextToken(this.opts.db, botId, peerId),
              ]);
              if (!tok) {
                await markPeerProactive(this.opts.db, botId, peerId, {
                  sent: false,
                });
                this.opts.log?.(
                  `[proactive] bot=${botId} peer=${peerId} action=no_ctx`,
                );
                skipped++;
                return;
              }
              if (
                freshPeer &&
                freshPeer.last_activity_at !== peer.last_activity_at
              ) {
                this.opts.log?.(
                  `[proactive] bot=${botId} peer=${peerId} action=skip reason=recent_activity`,
                );
                skipped++;
                return;
              }

              const result = await this.opts.chat.handleProactive({
                botAccountId: botId,
                peerId,
                contextToken: tok,
                idleHours: elig.idleHoursActual ?? cfg.idleHours,
              });

              if (result.kind === "skip" || result.kind === "reject") {
                await markPeerProactive(this.opts.db, botId, peerId, {
                  sent: false,
                });
                this.opts.log?.(
                  `[proactive] bot=${botId} peer=${peerId} action=skip ` +
                    `reason=${result.skipReason ?? result.kind} ` +
                    `idle=${(elig.idleHoursActual ?? 0).toFixed(1)}h`,
                );
                skipped++;
                return;
              }

              if (result.kind !== "reply") {
                await markPeerProactive(this.opts.db, botId, peerId, {
                  sent: false,
                });
                skipped++;
                return;
              }

              const parts: ReplyPart[] =
                result.parts && result.parts.length > 0
                  ? result.parts
                  : result.bubbles && result.bubbles.length > 0
                    ? result.bubbles.map((t) => ({
                        kind: "text" as const,
                        text: t,
                      }))
                    : result.text
                      ? [{ kind: "text" as const, text: result.text }]
                      : [];

              if (!parts.length) {
                await markPeerProactive(this.opts.db, botId, peerId, {
                  sent: false,
                });
                skipped++;
                return;
              }

              const ownerUserId = bot.owner_user_id || "";
              await this.opts.sendParts(
                client,
                peerId,
                tok,
                parts,
                ownerUserId,
              );

              await markPeerProactive(this.opts.db, botId, peerId, {
                sent: true,
              });
              await incrProactiveDayCount(this.opts.db, botId, peerId);
              await writeAudit(this.opts.db, "proactive_sent", "system", {
                botId,
                peerId,
                idleHours: elig.idleHoursActual,
                personaId: result.personaId,
              });
              sent++;
              this.opts.log?.(
                `[proactive] bot=${botId} peer=${peerId} action=send ` +
                  `idle=${(elig.idleHoursActual ?? 0).toFixed(1)}h ` +
                  `parts=${parts.length}`,
              );
            });
          } catch (err) {
            await markPeerProactive(this.opts.db, botId, peerId, {
              sent: false,
            }).catch(() => undefined);
            this.opts.log?.(
              `[proactive] bot=${botId} peer=${peerId} action=error: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          } finally {
            await releaseProactiveLock(this.opts.db, botId, peerId).catch(
              () => undefined,
            );
          }
        }
      }
    } finally {
      this.running = false;
    }
    if (sent || considered) {
      this.opts.log?.(
        `[proactive] tick done considered=${considered} sent=${sent} skipped=${skipped}`,
      );
    }
    return { sent, skipped, considered };
  }
}
