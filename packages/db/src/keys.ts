/**
 * Validate a single internal Redis key segment so user/route inputs can never
 * alias sibling prefixes via `:` or inject glob/control characters.
 */
export function assertKeyPart(raw: string, label = "key part"): string {
  const s = String(raw ?? "");
  if (!s) throw new Error(`invalid ${label}: empty`);
  if (/[:\s\x00-\x1f\x7f*?[\]]/.test(s)) {
    throw new Error(`invalid ${label}: contains forbidden delimiter or control char`);
  }
  return s;
}

/**
 * Encode external opaque IDs (e.g. WeChat peerId) safely inside multi-segment
 * keys without altering ordinary existing IDs (such as `wxid_...@im.wechat`).
 */
export function encodePeerKeyPart(raw: string): string {
  const s = String(raw ?? "");
  if (!s) throw new Error("invalid peerId: empty");
  if (/[\x00-\x1f\x7f]/.test(s)) {
    throw new Error("invalid peerId: contains control char");
  }
  if (!s.includes(":") && !s.includes("%")) return s;
  return s.replace(/%/g, "%25").replace(/:/g, "%3A");
}

export const K = {
  user: (id: string) => `wa:user:${assertKeyPart(id, "userId")}`,
  usersAll: "wa:users:all",
  adminIds: "wa:admins",
  /** One-shot atomic sentinel for first-user bootstrap admin grant */
  bootstrapAdminSentinel: "wa:bootstrap:admin",
  /** One-shot migration flag for cold-start userByName backfill */
  userByNameMigrated: "wa:migrated:user_by_name",
  session: (sid: string) => `wa:session:${assertKeyPart(sid, "sid")}`,
  /** SET of session ids (hashed for new sessions) for a user */
  sessionsByUser: (userId: string) => `wa:sessions:by:${assertKeyPart(userId, "userId")}`,
  oauthState: (state: string) => `wa:oauth:state:${assertKeyPart(state, "state")}`,

  // ── Invites (local password registration) ─────────────
  invite: (code: string) => `wa:invite:${assertKeyPart(code, "inviteCode")}`,
  invitesByUser: (userId: string) => `wa:invites:by:${assertKeyPart(userId, "userId")}`,
  inviteGenLog: (userId: string) => `wa:invite:genlog:${assertKeyPart(userId, "userId")}`,
  inviteSettings: "wa:settings:invites",
  runtimeSettings: "wa:settings:runtime",
  runtimeSettingsLock: "wa:settings:runtime:lock",

  bot: (id: string) => `wa:bot:${assertKeyPart(id, "botId")}`,
  /** Dedicated high-frequency getUpdates cursor (avoids full bot JSON RMW) */
  botCursor: (id: string) => `wa:bot:${assertKeyPart(id, "botId")}:cursor`,
  /** Sensitive iLink bot_token — encrypted at rest when secret configured */
  botCreds: (id: string) => `wa:bot:${assertKeyPart(id, "botId")}:creds`,
  botsAll: "wa:bots:all",
  botsByOwner: (userId: string) => `wa:bots:owner:${assertKeyPart(userId, "userId")}`,

  persona: (id: string) => `wa:persona:${assertKeyPart(id, "personaId")}`,
  personaSlug: (slug: string) => `wa:persona:slug:${assertKeyPart(slug, "personaSlug")}`,
  personasAll: "wa:personas:all",
  personasPublic: "wa:personas:public",
  /** Dedicated set of system/official persona IDs (avoids scanning full square) */
  personasSystem: "wa:personas:system",
  personaDefault: "wa:persona:default",
  personasByOwner: (userId: string) => `wa:personas:owner:${assertKeyPart(userId, "userId")}`,
  personaLib: (userId: string) => `wa:user:${assertKeyPart(userId, "userId")}:persona_lib`,
  personaVersion: (id: string) => `wa:pver:${assertKeyPart(id, "versionId")}`,
  personaVersions: (personaId: string) => `wa:persona:${assertKeyPart(personaId, "personaId")}:versions`,
  personaVersionSeq: (personaId: string) => `wa:persona:${assertKeyPart(personaId, "personaId")}:vseq`,

  peer: (botId: string, peerId: string) =>
    `wa:peer:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,
  peersByBot: (botId: string) => `wa:peers:bot:${assertKeyPart(botId, "botId")}`,
  peersAll: "wa:peers:all",

  assignment: (botId: string, peerId: string) =>
    `wa:asg:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,

  messages: (botId: string, peerId: string) =>
    `wa:msgs:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,
  msgCountUser: (botId: string, peerId: string) =>
    `wa:msgcount:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,

  memories: (botId: string, peerId: string, personaId: string) =>
    `wa:mem:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}:${assertKeyPart(personaId, "personaId")}`,
  /** SET of personaIds that have stored memories for (botId, peerId) */
  memoryPersonas: (botId: string, peerId: string) =>
    `wa:mem:personas:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,

  contextToken: (botId: string, peerId: string) =>
    `wa:ctx:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,

  proactivePeersByBot: (botId: string) => `wa:proactive:peers:${assertKeyPart(botId, "botId")}`,
  proactiveLock: (botId: string, peerId: string) =>
    `wa:proactive:lock:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,
  proactiveDayCount: (botId: string, peerId: string, day: string) =>
    `wa:proactive:day:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}:${assertKeyPart(day, "day")}`,

  audit: "wa:audit",
  /** Shared cross-node doctorSnapshot cache (TTL 30s) */
  doctorCache: "wa:cache:doctor",
  /** Pub/Sub channel for cross-node L1 cache invalidation */
  cacheInvalidationChannel: "wa:cache:inv",

  usageDay: (day: string) => `wa:usage:day:${assertKeyPart(day, "day")}`,
  usageDayUser: (day: string, userId: string) =>
    `wa:usage:day:${assertKeyPart(day, "day")}:user:${assertKeyPart(userId, "userId")}`,
  usageDayBot: (day: string, botId: string) =>
    `wa:usage:day:${assertKeyPart(day, "day")}:bot:${assertKeyPart(botId, "botId")}`,
  usageDayUsers: (day: string) => `wa:usage:day:${assertKeyPart(day, "day")}:users`,
  usageDayBots: (day: string) => `wa:usage:day:${assertKeyPart(day, "day")}:bots`,

  botsPollable: "wa:bots:pollable",
  botLease: (botId: string) => `wa:bot:${assertKeyPart(botId, "botId")}:lease`,
  botPaused: (botId: string) => `wa:bot:${assertKeyPart(botId, "botId")}:paused`,
  workersReg: "wa:workers:reg",
  workerMeta: (workerId: string) => `wa:worker:${assertKeyPart(workerId, "workerId")}`,
  workerBots: (workerId: string) => `wa:worker:${assertKeyPart(workerId, "workerId")}:bots`,
  workerFence: (workerId: string) => `wa:worker:${assertKeyPart(workerId, "workerId")}:fence`,
  workersFenced: "wa:workers:fenced",
  workerWeights: "wa:workers:weights",
  workerWeightsSeen: "wa:workers:weights:seen",
  inbox: "wa:inbox",
  inboundSeen: (dedupKey: string) => `wa:inbound:seen:${assertKeyPart(dedupKey, "dedupKey")}`,
  workerWake: "wa:worker:wake",

  botLogin: (sessionId: string) => `wa:botlogin:${assertKeyPart(sessionId, "sessionId")}`,
  botLoginsByOwner: (userId: string) => `wa:botlogin:owner:${assertKeyPart(userId, "userId")}`,

  sticker: (id: string) => `wa:sticker:${assertKeyPart(id, "stickerId")}`,
  stickerBlob: (id: string) => `wa:sticker:${assertKeyPart(id, "stickerId")}:blob`,
  stickersAll: "wa:stickers:all",
  stickersPublic: "wa:stickers:public",
  /** Dedicated set of system/official sticker IDs (avoids scanning full square) */
  stickersSystem: "wa:stickers:system",
  stickersPending: "wa:stickers:pending",
  stickersByOwner: (userId: string) => `wa:stickers:owner:${assertKeyPart(userId, "userId")}`,
  stickerSlug: (slug: string) => `wa:sticker:slug:${assertKeyPart(slug, "stickerSlug")}`,
  stickerLib: (userId: string) => `wa:user:${assertKeyPart(userId, "userId")}:sticker_lib`,

  llmProvider: (id: string) => `wa:llmp:${assertKeyPart(id, "providerId")}`,
  llmProvidersByOwner: (userId: string) => `wa:llmp:owner:${assertKeyPart(userId, "userId")}`,

  userByName: (lowerUsername: string) => `wa:user:name:${assertKeyPart(lowerUsername, "username")}`,
  bindUser: (userId: string) => `wa:bind:user:${assertKeyPart(userId, "userId")}`,
  bindPeer: (botId: string, peerId: string) =>
    `wa:bind:peer:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,
  bindCode: (code: string) => `wa:bind:code:${assertKeyPart(code, "bindCode")}`,
  connectReq: (requestId: string) => `wa:connect:req:${assertKeyPart(requestId, "requestId")}`,
  connectFrom: (botId: string, peerId: string) =>
    `wa:connect:from:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,
  connectTo: (botId: string, peerId: string) =>
    `wa:connect:to:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,
  p2pSession: (sessionId: string) => `wa:p2p:${assertKeyPart(sessionId, "sessionId")}`,
  p2pPeer: (botId: string, peerId: string) =>
    `wa:p2p:peer:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}`,
  p2pRequestDay: (botId: string, peerId: string, day: string) =>
    `wa:p2p:reqday:${assertKeyPart(botId, "botId")}:${encodePeerKeyPart(peerId)}:${assertKeyPart(day, "day")}`,
  blockSet: (userId: string) => `wa:block:${assertKeyPart(userId, "userId")}`,

  broadcast: (id: string) => `wa:broadcast:${assertKeyPart(id, "broadcastId")}`,
  /** Separate recipient snapshot key (30d TTL) so listing/polling jobs stays tiny */
  broadcastRecipients: (id: string) =>
    `wa:broadcast:${assertKeyPart(id, "broadcastId")}:recipients`,
  broadcastsAll: "wa:broadcasts:all",
  /** Lightweight queue of ONLY pending broadcast job IDs */
  broadcastsPending: "wa:broadcasts:pending",
  broadcastLock: (id: string) => `wa:broadcast:${assertKeyPart(id, "broadcastId")}:lock`,
  broadcastActive: "wa:broadcast:active",

  trySession: (sessionId: string) => `wa:try:${assertKeyPart(sessionId, "trySessionId")}`,
  trySessionMsgs: (sessionId: string) => `wa:try:${assertKeyPart(sessionId, "trySessionId")}:msgs`,
  /** Atomic per-session user-message counter (TTL mirrors session) */
  trySessionCount: (sessionId: string) => `wa:try:${assertKeyPart(sessionId, "trySessionId")}:cnt`,
  /** Active try-chat sessions index per user (ZSET score=expiryMs) */
  trySessionsByUser: (userId: string) => `wa:try:by:${assertKeyPart(userId, "userId")}`,
  tryDayCount: (userId: string, day: string) =>
    `wa:try:day:${assertKeyPart(userId, "userId")}:${assertKeyPart(day, "day")}`,

  releaseCurrent: "wa:release:current",
  releaseMeta: (version: string) => `wa:release:meta:${assertKeyPart(version, "releaseVersion")}`,
  releaseVersions: "wa:release:versions",
  releaseBlobMeta: (sha256: string) => `wa:release:blob:${assertKeyPart(sha256, "sha256")}`,
  releaseBlobChunk: (sha256: string, n: number) =>
    `wa:release:blob:${assertKeyPart(sha256, "sha256")}:${n}`,
  workerUpdate: (workerId: string) => `wa:worker:${assertKeyPart(workerId, "workerId")}:update`,
  workerUpdateStatus: (workerId: string) =>
    `wa:worker:${assertKeyPart(workerId, "workerId")}:update:status`,

  streamChannel: "wa:stream:events",
  streamRecent: "wa:stream:recent",
};
