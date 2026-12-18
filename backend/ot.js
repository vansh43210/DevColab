(function (root) {
  'use strict';

  function pushOp(ops, op) {
    if (op === 0 || op === '') return;
    const last = ops.length > 0 ? ops[ops.length - 1] : null;
    if (typeof op === 'number' && typeof last === 'number') {
      if ((op > 0 && last > 0) || (op < 0 && last < 0)) {
        ops[ops.length - 1] = last + op;
        return;
      }
    } else if (typeof op === 'string' && typeof last === 'string') {
      ops[ops.length - 1] = last + op;
      return;
    }
    ops.push(op);
  }

  function normalize(ops) {
    const out = [];
    for (let i = 0; i < ops.length; i++) {
      pushOp(out, ops[i]);
    }
    return out;
  }

  function isNoop(ops) {
    return ops.length === 0 || (ops.length === 1 && typeof ops[0] === 'number' && ops[0] > 0);
  }

  function baseLength(ops) {
    let len = 0;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (typeof op === 'number') {
        len += op > 0 ? op : -op;
      }
    }
    return len;
  }

  function targetLength(ops) {
    let len = 0;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (typeof op === 'number') {
        if (op > 0) len += op;
      } else {
        len += op.length;
      }
    }
    return len;
  }

  function fromChange(docLen, pos, del, ins) {
    const ops = [];
    if (pos > 0) pushOp(ops, pos);
    if (del > 0) pushOp(ops, -del);
    if (ins && ins.length > 0) pushOp(ops, ins);
    const rem = docLen - pos - del;
    if (rem > 0) pushOp(ops, rem);
    return ops;
  }

  function diffToOp(oldText, newText, cursorAfter) {
    if (oldText === newText) return null;
    const oldLen = oldText.length;
    const newLen = newText.length;
    const minLen = Math.min(oldLen, newLen);

    let start = 0;
    while (start < minLen && oldText.charCodeAt(start) === newText.charCodeAt(start)) {
      start++;
    }

    let oldEnd = oldLen;
    let newEnd = newLen;
    while (
      oldEnd > start &&
      newEnd > start &&
      oldText.charCodeAt(oldEnd - 1) === newText.charCodeAt(newEnd - 1)
    ) {
      oldEnd--;
      newEnd--;
    }

    // Disambiguate repeated character insertions/deletions using cursor position if available
    if (typeof cursorAfter === 'number' && cursorAfter >= 0) {
      const delta = newLen - oldLen;
      if (delta > 0 && oldEnd === start && cursorAfter < newEnd && cursorAfter >= delta) {
        const candidateStart = cursorAfter - delta;
        if (
          candidateStart >= 0 &&
          candidateStart < start &&
          oldText.slice(0, candidateStart) === newText.slice(0, candidateStart) &&
          oldText.slice(candidateStart) === newText.slice(cursorAfter)
        ) {
          start = candidateStart;
          oldEnd = candidateStart;
          newEnd = cursorAfter;
        }
      }
    }

    const del = oldEnd - start;
    const ins = newText.slice(start, newEnd);
    return fromChange(oldLen, start, del, ins);
  }

  function apply(doc, ops) {
    let idx = 0;
    const parts = [];
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (typeof op === 'number') {
        if (op > 0) {
          if (idx + op > doc.length) {
            throw new Error('OT apply retain out of bounds');
          }
          parts.push(doc.slice(idx, idx + op));
          idx += op;
        } else {
          const del = -op;
          if (idx + del > doc.length) {
            throw new Error('OT apply delete out of bounds');
          }
          idx += del;
        }
      } else {
        parts.push(op);
      }
    }
    if (idx !== doc.length) {
      throw new Error('OT apply length mismatch: expected ' + idx + ', got ' + doc.length);
    }
    return parts.join('');
  }

  function compose(opsA, opsB) {
    const out = [];
    let i1 = 0;
    let i2 = 0;
    let op1 = opsA[i1++];
    let op2 = opsB[i2++];

    while (op1 !== undefined || op2 !== undefined) {
      if (typeof op1 === 'number' && op1 < 0) {
        pushOp(out, op1);
        op1 = opsA[i1++];
        continue;
      }
      if (typeof op2 === 'string') {
        pushOp(out, op2);
        op2 = opsB[i2++];
        continue;
      }
      if (op1 === undefined || op2 === undefined) {
        throw new Error('OT compose length mismatch');
      }

      if (typeof op1 === 'string' && typeof op2 === 'number') {
        if (op2 > 0) {
          if (op1.length > op2) {
            pushOp(out, op1.slice(0, op2));
            op1 = op1.slice(op2);
            op2 = opsB[i2++];
          } else if (op1.length < op2) {
            pushOp(out, op1);
            op2 = op2 - op1.length;
            op1 = opsA[i1++];
          } else {
            pushOp(out, op1);
            op1 = opsA[i1++];
            op2 = opsB[i2++];
          }
        } else {
          const del2 = -op2;
          if (op1.length > del2) {
            op1 = op1.slice(del2);
            op2 = opsB[i2++];
          } else if (op1.length < del2) {
            op2 = -(del2 - op1.length);
            op1 = opsA[i1++];
          } else {
            op1 = opsA[i1++];
            op2 = opsB[i2++];
          }
        }
      } else if (typeof op1 === 'number' && op1 > 0 && typeof op2 === 'number') {
        if (op2 > 0) {
          if (op1 > op2) {
            pushOp(out, op2);
            op1 = op1 - op2;
            op2 = opsB[i2++];
          } else if (op1 < op2) {
            pushOp(out, op1);
            op2 = op2 - op1;
            op1 = opsA[i1++];
          } else {
            pushOp(out, op1);
            op1 = opsA[i1++];
            op2 = opsB[i2++];
          }
        } else {
          const del2 = -op2;
          if (op1 > del2) {
            pushOp(out, -del2);
            op1 = op1 - del2;
            op2 = opsB[i2++];
          } else if (op1 < del2) {
            pushOp(out, -op1);
            op2 = -(del2 - op1);
            op1 = opsA[i1++];
          } else {
            pushOp(out, -op1);
            op1 = opsA[i1++];
            op2 = opsB[i2++];
          }
        }
      } else {
        throw new Error('OT compose invalid state');
      }
    }

    return out;
  }

  /**
   * Transform two concurrent operations opA (priority) and opB against each other.
   * Returns [opAp, opBp] such that apply(apply(doc, opA), opBp) === apply(apply(doc, opB), opAp).
   */
  function transform(opsA, opsB) {
    const opsAp = [];
    const opsBp = [];
    let i1 = 0;
    let i2 = 0;
    let op1 = opsA[i1++];
    let op2 = opsB[i2++];

    while (op1 !== undefined || op2 !== undefined) {
      if (typeof op1 === 'string') {
        pushOp(opsAp, op1);
        pushOp(opsBp, op1.length);
        op1 = opsA[i1++];
        continue;
      }
      if (typeof op2 === 'string') {
        pushOp(opsAp, op2.length);
        pushOp(opsBp, op2);
        op2 = opsB[i2++];
        continue;
      }
      if (op1 === undefined || op2 === undefined) {
        throw new Error('OT transform length mismatch');
      }

      const len1 = op1 > 0 ? op1 : -op1;
      const len2 = op2 > 0 ? op2 : -op2;
      const minLen = Math.min(len1, len2);

      if (op1 > 0 && op2 > 0) {
        pushOp(opsAp, minLen);
        pushOp(opsBp, minLen);
      } else if (op1 < 0 && op2 > 0) {
        pushOp(opsAp, -minLen);
      } else if (op1 > 0 && op2 < 0) {
        pushOp(opsBp, -minLen);
      }
      // Both delete: emit nothing in either transformed op

      if (len1 > minLen) {
        op1 = op1 > 0 ? len1 - minLen : -(len1 - minLen);
      } else {
        op1 = opsA[i1++];
      }

      if (len2 > minLen) {
        op2 = op2 > 0 ? len2 - minLen : -(len2 - minLen);
      } else {
        op2 = opsB[i2++];
      }
    }

    return [opsAp, opsBp];
  }

  function transformIndex(index, ops, shiftAtExact) {
    let oldPos = 0;
    let newPos = 0;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (typeof op === 'number') {
        if (op > 0) {
          if (index <= oldPos + op) {
            return newPos + (index - oldPos);
          }
          oldPos += op;
          newPos += op;
        } else {
          const del = -op;
          if (index <= oldPos + del) {
            return newPos;
          }
          oldPos += del;
        }
      } else {
        if (oldPos < index || (oldPos === index && shiftAtExact)) {
          newPos += op.length;
        } else {
          return newPos + (index - oldPos);
        }
      }
    }
    return newPos;
  }

  function validateOps(ops) {
    if (!Array.isArray(ops)) return false;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (typeof op === 'number') {
        if (!Number.isInteger(op) || op === 0) return false;
      } else if (typeof op === 'string') {
        if (op.length === 0) return false;
      } else {
        return false;
      }
    }
    return true;
  }

  const api = {
    normalize,
    isNoop,
    baseLength,
    targetLength,
    fromChange,
    diffToOp,
    apply,
    compose,
    transform,
    transformIndex,
    validateOps
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.OT = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
