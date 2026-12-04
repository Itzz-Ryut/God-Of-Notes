import { randomUUID } from "node:crypto";
const buildRoomId = (documentId) => `doc:${documentId}`;


class RealtimeSessionRegistry {
  constructor() {
    this.#sessions = new Map();
    this.#connectionOwnership = new Map();
  }

  #sessions;
  #connectionOwnership;

  #createSession(documentId) {
    const session = {
      documentId,
      roomId: buildRoomId(documentId),
      createdAt: Date.now(),
      connections: new Map(),
      epoch: randomUUID(),
      transient: {},
    };
    this.#sessions.set(documentId, session);
    return session;
  }

  ensureSession(documentId) {
    let session = this.#sessions.get(documentId);
    if (!session) {
      session = this.#createSession(documentId);
    }
    return session;
  }

  addConnection(documentId, connectionId, { socketId, userId, capability }) {
    if (this.#connectionOwnership.has(connectionId)) {
      throw new Error("Socket must leave its current document before joining");
    }
    const session = this.ensureSession(documentId);
    const record = {
      connectionId,
      socketId,
      userId,
      capability,
      documentId,
      joinedAt: Date.now(),
    };
    session.connections.set(connectionId, record);
    this.#connectionOwnership.set(connectionId, documentId);
    return { session, record };
  }

  getSession(documentId) {
    return this.#sessions.get(documentId) ?? null;
  }

  getConnection(connectionId) {
    const documentId = this.#connectionOwnership.get(connectionId);
    if (!documentId) return null;
    return this.#sessions.get(documentId)?.connections.get(connectionId) ?? null;
  }

  getLiveState(documentId) {
    return this.#sessions.get(documentId)?.transient.liveState ?? null;
  }

  initLiveState(documentId, { state }) {
    const session = this.ensureSession(documentId);
    if (session.transient.liveState) {
      return { state: session.transient.liveState, initialized: false };
    }
    session.transient.liveState = state;
    return { state, initialized: true };
  }

  getLiveCrdt(documentId) {
    return this.#sessions.get(documentId)?.transient.crdt ?? null;
  }

  initLiveCrdt(documentId, { crdt, cache }) {
    const session = this.ensureSession(documentId);
    if (session.transient.crdt) {
      return {
        crdt: session.transient.crdt,
        state: session.transient.liveState,
        initialized: false,
      };
    }
    session.transient.crdt = crdt;
    session.transient.liveState = cache;
    return { crdt, state: session.transient.liveState, initialized: true };
  }

  setDocumentTitle(documentId, title) {
    const session = this.ensureSession(documentId);
    session.transient.documentTitle = title;
    return title;
  }

  getDocumentTitle(documentId) {
    return this.#sessions.get(documentId)?.transient.documentTitle ?? null;
  }

  replaceLiveState(documentId, snapshot) {
    const session = this.#sessions.get(documentId);
    if (!session) return;
    session.transient.liveState = snapshot;
  }

  destroySession(documentId) {
    const session = this.#sessions.get(documentId);
    if (!session) return false;
    session.transient.crdt?.destroy();
    for (const connectionId of session.connections.keys()) {
      this.#connectionOwnership.delete(connectionId);
    }
    this.#sessions.delete(documentId);
    return true;
  }

  removeConnection(connectionId) {
    const documentId = this.#connectionOwnership.get(connectionId);
    if (!documentId) {
      return { removed: false, sessionClosed: false, documentId: null };
    }
    const session = this.#sessions.get(documentId);
    session.connections.delete(connectionId);
    this.#connectionOwnership.delete(connectionId);

    const sessionClosed = session.connections.size === 0;
    return { removed: true, sessionClosed, documentId };
  }

  connectionCount() {
    return this.#connectionOwnership.size;
  }

  sessionCount() {
    return this.#sessions.size;
  }

  connectionsIn(documentId) {
    return this.#sessions.get(documentId)?.connections.size ?? 0;
  }

  hasSession(documentId) {
    return this.#sessions.has(documentId);
  }
}

const realtimeSessionRegistry = new RealtimeSessionRegistry();

export { RealtimeSessionRegistry, realtimeSessionRegistry, buildRoomId };
