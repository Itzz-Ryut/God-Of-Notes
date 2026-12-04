import * as Y from "yjs";

import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProsemirrorJSON } from 'y-prosemirror';
import { editorSchema, strictContent } from '../../shared/prosemirrorSchema.js';

const MAX_UPDATE_BYTES = 256 * 1024;

const createCrdtDocument = (snapshot) => {
  try {
    const doc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(editorSchema, strictContent(snapshot), doc.getXmlFragment('prosemirror'));
    return { ok: true, reason: null, doc };
  } catch (error) { return { ok: false, reason: error.message, doc: null }; }
};

const extractSnapshot = (doc) => {
  if ([...doc.share.keys()].some(key => key !== 'prosemirror')) throw new Error('Unsupported shared content');
  return strictContent(yXmlFragmentToProsemirrorJSON(doc.getXmlFragment('prosemirror')));
};

const applyCrdtUpdate = (doc, updateBytes) => {
  if (!(updateBytes instanceof Uint8Array) || updateBytes.length === 0) {
    return { ok: false, reason: "invalid update payload" };
  }

  if (updateBytes.length > MAX_UPDATE_BYTES) {
    return { ok: false, reason: "oversized update" };
  }

  try {
    Y.applyUpdate(doc, updateBytes);
    // An update can be syntactically valid but require a rejected predecessor.
    // Only staged documents reach this gate; pending changes must never be ACKed.
    if (doc.store.pendingStructs || doc.store.pendingDs) {
      return { ok: false, reason: "MISSING_DEPENDENCIES" };
    }
    return { ok: true, reason: null };
  } catch {
    return { ok: false, reason: "invalid crdt payload" };
  }
};

const encodeFullState = (doc) => Y.encodeStateAsUpdate(doc);

// Preserve CRDT identities while staging an edit before its database write.
const cloneCrdtDocument = (doc) => {
  const clone = new Y.Doc();
  Y.applyUpdate(clone, Y.encodeStateAsUpdate(doc));
  return clone;
};

const applyTrustedCrdtUpdate = (target, update) => {
  Y.applyUpdate(target, update);
};

const reconcilePatchIntoLiveState = (doc, content) => {
  try {
    prosemirrorJSONToYXmlFragment(editorSchema, strictContent(content), doc.getXmlFragment('prosemirror'));
    return { ok: true, reason: null };
  } catch (error) { return { ok: false, reason: error.message }; }
};

export {
  MAX_UPDATE_BYTES,
  createCrdtDocument,
  extractSnapshot,
  applyCrdtUpdate,
  encodeFullState,
  cloneCrdtDocument,
  applyTrustedCrdtUpdate,
  reconcilePatchIntoLiveState,
};
