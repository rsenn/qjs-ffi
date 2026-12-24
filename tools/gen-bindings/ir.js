import { runLayoutDump } from "./clang.js";
import { normalizeType, splitFunctionType, sizeOfC, mapCType } from "./types.js";
import { header } from "./emit/common.js";
import { assignVtableSlots, unslottedVirtuals } from "./vtable.js";

/* Builds a name -> underlying-type-string map from every top-level
 * TypedefDecl, for resolving a return type's typedef name in mapCType().
 * Prefers desugaredQualType (clang's fully-resolved canonical type, present
 * whenever it differs from qualType) over qualType, so most real-world
 * typedefs (FT_Error -> int, cairo_status_t -> enum _cairo_status) resolve
 * in a single lookup.
 */
export function collectTypedefs(root) {
  const typedefs = {};
  const add = (name, node) => {
    if(!Object.prototype.hasOwnProperty.call(typedefs, name)) typedefs[name] = node.type.desugaredQualType || node.type.qualType;
  };

  // a typedef inside a namespace or a class is known by its qualified name
  // and by the bare one, which is how clang spells it where it is in scope:
  // `typedef double StkFloat;` in namespace stk is "StkFloat" in stk's methods
  walkDecls(root.inner, (node, scope) => {
    if((node.kind === "TypedefDecl" || node.kind === "TypeAliasDecl") && node.name && node.type) {
      add(scope + node.name, node);
      add(node.name, node);
    }
  });

  return typedefs;
}

/* Resolves one EnumConstantDecl's value: the explicit initializer's
 * evaluated value (clang's ast-dump always gives this as a plain decimal
 * string, even for hex literals or `A | B`-style expressions), or the
 * previous constant's value + 1 for an implicit one -- same rule the C
 * standard uses.
 */
function firstValue(node) {
  for(const x of node.inner || []) {
    const v = "value" in x ? x.value : firstValue(x);

    if(v !== undefined) return v;
  }

  return undefined;
}

function enumConstants(enumDecl) {
  const constants = [];
  let next = 0;

  for(const c of enumDecl.inner || []) {
    if(c.kind !== "EnumConstantDecl") continue;

    const init = firstValue(c);
    const value = init !== undefined ? Number(init) : next;

    constants.push({ name: c.name, value });
    next = value + 1;
  }

  return constants;
}

/* Builds an index for resolving enum-typed return/parameter types back to
 * their full enumerator list:
 *   - enumsById: EnumDecl node id -> { name (tag, or null if anonymous),
 *     constants }, from every top-level EnumDecl that carries its full
 *     definition (a bare forward-reference node has no `inner`).
 *   - tagToId: enum tag name -> id, for the "enum TAG" spelling mapCType()
 *     sees directly (e.g. cairo_status_t's own qualType is "enum _cairo_status").
 *   - typedefToEnumId: typedef name -> id, for the `typedef enum { ... }
 *     Name;` idiom (named or anonymous tag), where mapCType() instead sees

 *     the bare typedef name. clang links a TypedefDecl to the EnumDecl it
 *     wraps via an intermediate ElaboratedType child's `ownedTagDecl.id`,
 *     which is the same id as that EnumDecl's own top-level definition.
 */
export function collectEnumIndex(root) {
  const enumsById = {};
  const tagToId = {};
  const typedefToEnumId = {};

  walkDecls(root.inner, (node, scope) => {
    if(node.kind === "EnumDecl" && node.inner) {
      enumsById[node.id] = { name: node.name || null, constants: enumConstants(node) };
      if(node.name) tagToId[scope + node.name] = node.id;
    } else if(node.kind === "TypedefDecl" && node.inner) {
      const owned = ownedTag(node);

      if(owned && owned.kind === "EnumDecl") typedefToEnumId[scope + node.name] = owned.id;
    }
  });

  return { enumsById, tagToId, typedefToEnumId };
}

/* Calls fn(node, scope) for every declaration under `nodes`, `scope` being
 * its qualified-name prefix ("ns::Class::"). Descends into namespaces, extern
 * "C" blocks and the public part of C++ classes: `access` is the access
 * level in force at the start of `nodes` (undefined: public, as in a
 * namespace).
 */
export function walkDecls(nodes, fn, scope = "", access) {
  for(const node of nodes || []) {
    if(node.kind === "AccessSpecDecl") {
      access = node.access;
      continue;
    }
    if(access && access !== "public") continue;

    fn(node, scope);

    if(node.kind === "LinkageSpecDecl") walkDecls(node.inner, fn, scope);
    else if(node.kind === "NamespaceDecl" && node.name) walkDecls(node.inner, fn, scope + node.name + "::");
    else if(node.kind === "CXXRecordDecl" && node.name && !node.isImplicit) walkDecls(node.inner, fn, scope + node.name + "::", node.tagUsed === "class" ? "private" : "public");
  }
}

/* C++ declarations that live inside a class and are collected on their own. */
const NESTED_KINDS = new Set(["CXXRecordDecl", "EnumDecl", "TypedefDecl", "TypeAliasDecl"]);

const CLASS_MEMBER_KINDS = new Set(["CXXMethodDecl", "CXXConstructorDecl", "CXXDestructorDecl"]);

/* In C++ mode every struct is a CXXRecordDecl; one that declares no
 * methods and has no bases is still just data, i.e. an IR `structs` entry. */
function isPlainRecord(node) {
  return !(node.bases && node.bases.length) && !(node.inner || []).some(c => !c.isImplicit && CLASS_MEMBER_KINDS.has(c.kind));
}

/* The spelling clang gives an instantiation, `Size_<int>` or `Vec<float, 3>`,
 * or null when an argument is neither a type nor an integer. */
function specializationName(node) {
  const args = (node.inner || []).filter(c => c.kind === "TemplateArgument");

  if(!args.length || args.some(a => !(a.type || typeof a.value === "number"))) return null;
  return node.name + "<" + args.map(a => (a.type ? a.type.qualType : a.value)).join(", ") + ">";
}

/* Replaces every class template of the AST by one plain struct per
 * instantiation the header names, so `Size_<int>` is a struct like any other:
 * the pattern's data members with the template parameters replaced by the
 * arguments (`T width` -> `int width`), no methods. A pattern with bases, or
 * an argument of another kind, is left out. Runs before the layout probe,
 * which gets the sizes and offsets from clang. */
export function lowerSpecializations(ast) {
  const templates = new Map();
  const made = new Set();

  /* splits `int, Size_<int>, 3` at the commas outside <> */
  const splitArgs = text => {
    const list = [];
    let depth = 0;
    let from = 0;

    for(let i = 0; i < text.length; i++) {
      if(text[i] === "<") depth++;
      else if(text[i] === ">") depth--;
      else if(text[i] === "," && depth === 0) (list.push(text.slice(from, i).trim()), (from = i + 1));
    }

    list.push(text.slice(from).trim());
    return list;
  };

  /* one struct for the instantiation `name` with the argument spellings
   * `args`; an instance a field names that clang did not list is made too */
  const instantiate = (template, args, extra) => {
    const name = template.name + "<" + args.join(", ") + ">";

    if(made.has(name) || args.length !== template.params.length) return;
    made.add(name);

    const subst = t => t && template.params.reduce((s, p, i) => s.replace(new RegExp("\\b" + p + "\\b", "g"), args[i]), t);
    const fields = template.pattern.inner
      .filter(c => c.kind === "FieldDecl")
      .map(f => ({ ...f, type: { ...f.type, qualType: subst(f.type.qualType), ...(f.type.desugaredQualType ? { desugaredQualType: subst(f.type.desugaredQualType) } : {}) } }));

    extra.push({ kind: "CXXRecordDecl", name, tagUsed: template.pattern.tagUsed, completeDefinition: true, inner: fields });

    for(const f of fields) {
      const m = /^(?:const )?(\w+)<(.*)>(?: \[\d+\])*$/.exec(f.type.qualType.trim());

      if(m && templates.has(m[1])) instantiate(templates.get(m[1]), splitArgs(m[2]), extra);
    }
  };

  const collect = nodes => {
    for(const node of nodes) {
      if(node.kind === "NamespaceDecl" || node.kind === "LinkageSpecDecl") collect(node.inner || []);
      else if(node.kind === "ClassTemplateDecl") {
        const pattern = (node.inner || []).find(c => c.kind === "CXXRecordDecl");

        if(pattern && pattern.completeDefinition && !(pattern.bases || []).length)
          templates.set(node.name, { name: node.name, pattern, params: (node.inner || []).filter(c => c.kind === "TemplateTypeParmDecl" || c.kind === "NonTypeTemplateParmDecl").map(c => c.name) });
      }
    }
  };

  const lower = nodes => {
    const out = [];

    for(const node of nodes) {
      if(node.kind === "NamespaceDecl" || node.kind === "LinkageSpecDecl") {
        if(node.inner) node.inner = lower(node.inner);
        out.push(node);
      } else if(node.kind === "ClassTemplateDecl") {
        const template = templates.get(node.name);
        const extra = [];

        if(template)
          for(const spec of (node.inner || []).filter(c => c.kind === "ClassTemplateSpecializationDecl")) {
            const args = (spec.inner || []).filter(c => c.kind === "TemplateArgument");

            if(args.some(a => !(a.type || typeof a.value === "number"))) continue;
            instantiate(
              template,
              args.map(a => (a.type ? a.type.qualType : String(a.value))),
              extra,
            );
          }

        extra.forEach((e, i) => out.push(i === 0 ? { ...e, loc: node.loc, line: node.line } : e));
      } else {
        out.push(node);
      }
    }

    return out;
  };

  collect(ast.inner || []);
  ast.inner = lower(ast.inner || []);
}

/* Walks the translation unit's top-level declarations, tracking the
 * "current file" the way clang's own -ast-dump=json does: a node's
 * loc.file is only present when it differs from the previous node's, so a
 * node without one belongs to whatever file was last seen (see the sample
 * dump this was validated against -- system-header typedefs pulled in via
 * #include get their own file, then it switches back once real nodes from
 * a file accepted by `isSourceFile` start).
 */
export function collectIR(root, isSourceFile, idPrefix) {
  const ir = newIR();
  const seen = new Set();
  const typedefs = collectTypedefs(root);
  const enumIndex = collectEnumIndex(root);
  const recordTypedefs = collectRecordTypedefs(root);
  const enumIds = new Set();
  let currentFile = null;

  function addEnum(id) {
    const e = id !== undefined && enumIndex.enumsById[id];
    if(!e || enumIds.has(id)) return;
    enumIds.add(id);
    ir.enums.push({ id: idPrefix + id, name: e.name, kind: "enum", fields: e.constants.map(c => ({ name: c.name, type: "number", value: c.value })) });
  }

  function typeName(m, qualType) {
    return m.supported ? m.cf : normalizeType(qualType);
  }

  for(const node of root.inner || []) {
    if(node.loc && node.loc.file !== undefined) currentFile = node.loc.file;

    if(!isSourceFile(currentFile)) continue;

    collectDecl(node, "");
  }

  /* `scope` is the qualified-name prefix of the namespace/class `node` is in. */
  function collectDecl(node, scope) {
    if(node.isImplicit) return;

    switch (node.kind) {
      case "EnumDecl":
        if(node.inner) addEnum(node.id);
        break;
      case "RecordDecl":
        collectStruct(node, scope);
        break;
      case "CXXRecordDecl":
        if(isPlainRecord(node)) collectStruct(node, scope);
        else collectClass(node, scope);
        break;
      case "VarDecl":
        collectVariable(node);
        break;
      case "FunctionDecl":
        collectFunction(node, scope);
        break;
      case "TypedefDecl":
      case "TypeAliasDecl":
        collectTypedef(node, scope);
        break;
      case "LinkageSpecDecl":
        for(const child of node.inner || []) collectDecl(child, scope);
        break;
      case "NamespaceDecl":
        if(node.name) for(const child of node.inner || []) collectDecl(child, scope + node.name + "::");
        break;
    }
  }

  /* The layout clang dumped for the record type spelled `name`, if any. */
  function layoutOf(name) {
    const l = (root.layouts || {})[normalizeType(name)];

    return l && l.align !== undefined ? l : undefined;
  }

  /* { size, align } in bytes of the C type `cType` (`resolved` being its
   * canonical spelling), or null if it cannot be told from the type alone:
   * scalars, pointers, arrays of those and records clang laid out. */
  function typeInfo(cType, resolved) {
    const t = resolved || cType;
    const array = /^(.*?)\s*((?:\[\d+\])+)$/.exec(t);

    if(array) {
      const elem = typeInfo(array[1], null);
      const count = [...array[2].matchAll(/\[(\d+)\]/g)].reduce((n, d) => n * Number(d[1]), 1);

      return elem && { size: elem.size * count, align: elem.align };
    }

    const m = mapCType(t, typedefs, enumIndex);

    if(m.supported) {
      const size = sizeOfC(m, t, typedefs, enumIndex);

      return size === null ? null : { size, align: size };
    }

    const l = layoutOf(cType) || (resolved && layoutOf(resolved));

    return l ? { size: l.size, align: l.align } : null;
  }

  /* Bit offsets of the fields of a record clang could not lay out (a member
   * of incomplete type spoils the whole record): fields placed one after the
   * other at their natural alignment, bitfields packed into units of their
   * declared type like the x86-64 ABI does, up to the first field whose size
   * is unknown; the rest stay undefined. A packed record is not attempted. */
  function fallbackOffsets(node) {
    const fields = (node.inner || []).filter(c => c.kind === "FieldDecl");
    const offsets = [];
    const up = (n, a) => Math.ceil(n / a) * a;
    let cursor = 0;

    if((node.inner || []).some(c => c.kind === "PackedAttr")) return offsets;

    for(const f of fields) {
      const info = typeInfo(f.type.qualType, f.type.desugaredQualType);
      if(!info) break;

      if(f.isBitfield) {
        const unit = 8 * info.size;
        const width = Number(((f.inner || []).find(x => "value" in x) || {}).value);

        if(node.tagUsed === "union") offsets.push(0);
        else if(width === 0) offsets.push((cursor = up(cursor, unit)));
        else {
          if((cursor % unit) + width > unit) cursor = up(cursor, unit);
          offsets.push(cursor);
          cursor += width;
        }
      } else if(node.tagUsed === "union") {
        offsets.push(0);
      } else {
        cursor = up(cursor, 8 * info.align);
        offsets.push(cursor);
        cursor += 8 * info.size;
      }
    }

    return offsets;
  }

  /* One struct member: `type` is the C type as written, `offset` and `size`
   * bytes (null where unknown), `ffi` what mapCType() makes of it. `bitOffset`
   * is the absolute bit offset from the layout dump and `size` the probed
   * byte size. A bitfield's `offset`/`size` are those of its storage unit (the
   * declared type, aligned) and its `bitOffset` is relative to that unit; a
   * reference member occupies a pointer. */
  function structField(node, bitOffset, size) {
    const cType = node.type.qualType;
    const m = mapCType((node.type && (node.type.desugaredQualType || cType)) || "", typedefs, enumIndex);
    const field = { name: node.name || "", type: cType, offset: null, size: null };
    const info = typeInfo(cType, node.type.desugaredQualType);

    if(size === undefined || /&$/.test(cType)) size = /&$/.test(cType) ? 8 : info ? info.size : null;

    if(node.isBitfield) {
      const unit = info ? info.size : null;

      field.size = unit;
      field.bits = Number(((node.inner || []).find(x => "value" in x) || {}).value);
      field.bitOffset = null;

      if(bitOffset !== undefined && unit) {
        field.offset = Math.floor(bitOffset / (8 * unit)) * unit;
        field.bitOffset = bitOffset - field.offset * 8;
      }
    } else {
      field.size = size;
      if(bitOffset !== undefined) field.offset = bitOffset / 8;
    }

    field.ffi = typeName(m, cType);
    addEnum(m.enumId);
    return field;
  }

  /* The members of the anonymous struct/union types of `node`'s fields, which
   * the field only names by position ("union S::(anonymous at f.h:3:2)"):
   * `members` on each such field, { type, fields } with offsets relative to
   * the anonymous record. by-value.js reads them to lay out a union. */
  function isAnon(n) {
    return (n.kind === "RecordDecl" || n.kind === "CXXRecordDecl") && !n.name && !n.isImplicit && n.completeDefinition;
  }

  function anonType(qualType) {
    return /\((anonymous|unnamed)\b/.test(qualType) && !/\]$/.test(qualType);
  }

  function anonMembers(node) {
    const queue = (node.inner || []).filter(isAnon);
    const union = node.tagUsed === "union";
    const up = (n, a) => Math.ceil(n / a) * a;
    const fields = [];
    let size = 0;
    let align = 1;
    let cursor = 0;
    let known = true;

    for(const child of (node.inner || []).filter(c => c.kind === "FieldDecl")) {
      const rec = anonType(child.type.qualType) && queue.shift();
      const inner = rec && anonMembers(rec);
      const info = inner ? inner.layout : typeInfo(child.type.qualType, child.type.desugaredQualType);
      const f = structField(child, undefined, info ? info.size : null);

      if(inner) f.members = inner.members;

      if(!info || child.isBitfield) known = false;
      else {
        const at = union ? 0 : up(cursor, info.align);

        f.offset = at;
        f.size = info.size;
        cursor = at + info.size;
        size = Math.max(size, cursor);
        align = Math.max(align, info.align);
      }

      fields.push(f);
    }

    return { members: { type: node.tagUsed || "struct", fields }, layout: known ? { size: up(size, align), align } : null };
  }

  /* typedef / using: `type` is the FFIType name when the aliased type maps to
   * one (else the C type), `record` the struct it names, if any. */
  function collectTypedef(node, scope) {
    const name = node.name && scope + node.name;
    if(!name || seen.has("typedef " + name)) return;
    seen.add("typedef " + name);

    const cType = node.type.qualType;
    const resolved = node.type.desugaredQualType;
    const m = mapCType(resolved || cType, typedefs, enumIndex);
    const entry = { name, kind: node.kind === "TypeAliasDecl" ? "using" : "typedef", type: typeName(m, cType), cType };
    const owned = ownedTag(node);
    const layout = (root.layouts || {})["typedef " + name];

    if(resolved && resolved !== cType) entry.resolved = resolved;
    if(owned && (owned.kind === "RecordDecl" || owned.kind === "CXXRecordDecl")) entry.record = owned.name ? scope + owned.name : (recordTypedefs[owned.id] || [])[0];
    if(layout) entry.size = layout.size;
    ir.typedefs.push(entry);
  }

  function collectStruct(node, scope) {
    if(!node.completeDefinition) return;

    const aliases = recordTypedefs[node.id] || [];
    const name = node.name ? scope + node.name : aliases[0];
    if(!name || seen.has("struct " + name)) return;
    seen.add("struct " + name);

    const fields = [];
    const layout = (root.layouts || {})[node.name ? (node.tagUsed || "struct") + " " + name : aliases[0]];
    const offsets = layout ? layout.offsets : fallbackOffsets(node);
    let packed = false;
    let access = node.kind === "CXXRecordDecl" && node.tagUsed === "class" ? "private" : "public";
    const anon = (node.inner || []).filter(isAnon);
    let fieldIndex = 0;

    for(const child of node.inner || []) {
      if(child.kind === "AccessSpecDecl") access = child.access;
      if(child.kind === "PackedAttr") packed = true;
      if(NESTED_KINDS.has(child.kind) && access === "public") collectDecl(child, name + "::");
      if(child.kind !== "FieldDecl") continue;

      // Every field takes a layout slot, but only public ones are listed.
      const index = fieldIndex++;
      const rec = anonType(child.type.qualType) && anon.shift();

      if(access === "public") {
        const f = structField(child, offsets[index], layout && layout.fieldSizes && layout.fieldSizes[child.name]);

        if(rec) {
          const a = anonMembers(rec);

          f.members = a.members;
          if(f.size === null && a.layout) f.size = a.layout.size;
        }

        fields.push(f);
      }
    }

    const s = { name, type: node.tagUsed || "struct", size: layout ? layout.size : null, align: layout ? layout.align : null, line: node.line === undefined ? null : node.line, methods: [], fields };
    if(aliases.length) s.typedefs = aliases;
    if(packed) s.packed = true;
    ir.structs.push(s);
  }

  function variableField(node) {
    const qualType = (node.type && (node.type.desugaredQualType || node.type.qualType)) || "";
    const isConst = isConstType(qualType);
    const value = node.inner && node.inner.length ? constValue(node.inner[0]) : undefined;
    const m = mapCType(qualType, typedefs, enumIndex);
    const field = { name: node.name, type: typeName(m, node.type.qualType), cType: node.type.qualType };

    if(isConst) field.const = true;
    if(value !== undefined) field.value = value;
    return { field, m, isConst, value };
  }

  function collectVariable(node) {
    if(seen.has("var " + node.name)) return;

    const { field, m, isConst, value } = variableField(node);

    // A static variable is only worth exporting as a compile-time constant.
    if(node.storageClass === "static" && (!isConst || value === undefined)) return;

    seen.add("var " + node.name);
    ir.fields.push(field);
    addEnum(m.enumId);
  }

  /* The value of a literal default argument (`int b = 3`, `-1.5`, `true`,
   * `"hi"`, `nullptr`, an enum constant, integer arithmetic of these), or
   * undefined when the expression is anything else (a call, a name). */
  function defaultValue(e) {
    const inner = (e.inner || [])[0];

    switch (e.kind) {
      case "IntegerLiteral":
        return Number(e.value);
      case "FloatingLiteral":
        return Number(e.value);
      case "CharacterLiteral":
        return Number(e.value);
      case "CXXBoolLiteralExpr":
        return !!e.value;
      case "CXXNullPtrLiteralExpr":
        return null;
      case "StringLiteral":
        return /^"(?:[^"\\]|\\[^x0-7])*"$/.test(e.value) ? JSON.parse(e.value) : undefined;
      case "ImplicitCastExpr":
      case "ParenExpr":
      case "ExprWithCleanups":
      case "CXXDefaultArgExpr":
      case "CStyleCastExpr":
      case "CXXStaticCastExpr":
      case "ConstantExpr":
        return inner && defaultValue(inner);
      case "DeclRefExpr": {
        const d = e.referencedDecl;
        const values =
          d && d.kind === "EnumConstantDecl"
            ? Object.values(enumIndex.enumsById)
                .flatMap(x => x.constants)
                .filter(c => c.name === d.name)
                .map(c => c.value)
            : [];

        return values.length && values.every(v => v === values[0]) ? values[0] : undefined;
      }
      case "UnaryOperator": {
        const v = inner && defaultValue(inner);

        if(typeof v !== "number" && typeof v !== "boolean") return undefined;
        return { "-": -v, "+": +v, "~": ~v, "!": !v }[e.opcode];
      }
      case "BinaryOperator": {
        const [a, b] = (e.inner || []).map(defaultValue);

        if(typeof a !== "number" || typeof b !== "number") return undefined;
        return { "+": a + b, "-": a - b, "*": a * b, "<<": a << b, ">>": a >> b, "|": a | b, "&": a & b }[e.opcode];
      }
    }

    return undefined;
  }

  /* Maps a function/method/constructor node's signature and returns
   * { isConst, ...the IR call description } (see describeCall), or null after
   * recording why in `skipped` under `label`.
   */
  function callable(node, label) {
    const split = splitFunctionType(node.type.qualType);
    if(!split) {
      ir.skipped.push({ name: label, reason: 'could not parse function type "' + node.type.qualType + '"' });
      return null;
    }

    const retMap = mapCType(split.returnType, typedefs, enumIndex, 0, true);
    if(!retMap.supported) {
      ir.skipped.push({ name: label, reason: "return type: " + retMap.reason });
      return null;
    }

    const params = [];

    for(const child of node.inner || []) {
      if(child.kind !== "ParmVarDecl") continue;

      const qualType = (child.type && (child.type.desugaredQualType || child.type.qualType)) || "";
      const pm = mapCType(qualType, typedefs, enumIndex, 0, true);

      if(!pm.supported) {
        ir.skipped.push({ name: label, reason: "parameter " + (child.name || "#" + params.length) + " (" + qualType + "): " + pm.reason });
        return null;
      }

      params.push({ name: child.name || "a" + params.length, type: pm, init: (child.inner || [])[0] });
    }

    /* the values of the last arguments that have a literal default */
    const defaults = [];

    for(let i = params.length - 1; i >= 0 && params[i].init; i--) {
      const v = defaultValue(params[i].init);

      if(v === undefined) break;
      defaults.unshift(v);
    }

    const used = [retMap, ...params.map(p => p.type)].map(m => m.enumId).filter(id => id !== undefined);
    for(const id of used) addEnum(id);

    /* Where a struct is passed or returned by value (at -1: the return
     * value), to be settled by resolveByValue(). */
    const byValue = [retMap, ...params.map(p => p.type)].map((m, i) => m.byValue && { ...m.byValue, at: i - 1 }).filter(Boolean);

    return {
      isConst: split.isConst,
      args: params.map(p => p.name + ": " + p.type.cf),
      returns: retMap.cf,
      ...(defaults.length ? { defaults } : {}),
      ...(node.variadic ? { variadic: true } : {}),
      enums: [...new Set(used)].map(id => idPrefix + id),
      ...(byValue.length ? { byValue } : {}),
    };
  }

  function collectFunction(node, scope) {
    if(node.storageClass === "static") return;

    const cxx = node.mangledName && node.mangledName !== node.name;
    const key = cxx ? node.mangledName : node.name;
    if(seen.has(key)) return;

    const name = cxx ? scope + node.name : node.name;

    if(cxx && node.name.startsWith("operator")) {
      ir.skipped.push({ name, reason: "operators are not supported" });
      return;
    }

    const call = callable(node, name);
    if(!call) return;

    seen.add(key);

    const { isConst, ...description } = call;
    ir.methods.push({ name, kind: "function", ...(cxx ? { mangledName: node.mangledName } : {}), ...description });
  }

  /* A C++ class: its public fields, constructors, methods and (single)
   * destructor, each with the `mangledName` clang gives it, which is what
   * dlsym() needs. Private/protected members are only counted for field
   * offsets. A nested class or enum is collected on its own, qualified.
   */
  function collectClass(node, scope) {
    if(!node.completeDefinition || !node.name) return;

    const name = scope + node.name;
    if(seen.has("class " + name)) return;
    seen.add("class " + name);

    const tag = node.tagUsed || "class";
    const layout = (root.layouts || {})[tag + " " + name];
    const info = node.definitionData || {};
    const offsets = layout ? layout.offsets : fallbackOffsets(node);
    const cls = { name, type: tag, size: null, align: null, line: node.line === undefined ? null : node.line, bases: [], methods: [], fields: [], constructors: [] };
    let access = tag === "class" ? "private" : "public";
    let fieldIndex = 0;
    const sigs = new Map();

    if(layout) ((cls.size = layout.size), (cls.align = layout.align));
    if(info.isAbstract) cls.abstract = true;
    if(info.isPolymorphic) cls.polymorphic = true;
    if(info.canPassInRegisters && (node.bases || []).length <= 1 && !(node.bases || []).some(b => b.isVirtual)) cls.byValue = true;
    if((node.inner || []).some(c => c.kind === "FinalAttr")) cls.final = true;

    for(const base of node.bases || []) {
      const entry = { name: base.type.desugaredQualType || base.type.qualType, access: base.access };

      if(base.isVirtual) entry.virtual = true;
      cls.bases.push(entry);
    }

    for(const child of node.inner || []) {
      if(child.kind === "AccessSpecDecl") {
        access = child.access;
        continue;
      }

      if(child.kind === "FieldDecl") {
        const index = fieldIndex++;
        if(access === "public") cls.fields.push(structField(child, offsets[index], layout && layout.fieldSizes && layout.fieldSizes[child.name]));
        continue;
      }

      if(child.isImplicit || child.explicitlyDeleted || access !== "public") continue;

      const label = name + "::" + child.name;

      switch (child.kind) {
        case "CXXRecordDecl":
        case "EnumDecl":
        case "TypedefDecl":
        case "TypeAliasDecl":
          collectDecl(child, name + "::");
          break;
        case "VarDecl": {
          const { field, m } = variableField(child);

          cls.fields.push({
            name: field.name,
            type: field.cType,
            ffi: field.type,
            ...(field.const ? { const: true } : {}),
            ...(field.value === undefined ? {} : { value: field.value }),
            static: true,
            mangledName: child.mangledName,
          });
          addEnum(m.enumId);
          break;
        }
        case "CXXDestructorDecl":
          cls.destructor = { mangledName: child.mangledName };
          if(child.virtual) cls.destructor.virtual = true;
          break;
        case "CXXConstructorDecl":
        case "CXXMethodDecl": {
          if(child.name.startsWith("operator")) {
            ir.skipped.push({ name: label, reason: "operators are not supported" });
            break;
          }

          // An abstract class is never a complete object: only the base-object
          // constructor (C2) is emitted, no C1 to dlsym().
          if(child.kind === "CXXConstructorDecl" && info.isAbstract) break;

          const call = callable(child, label);
          if(!call) break;

          const { isConst, ...description } = call;
          const entry = { name: child.name, kind: child.kind === "CXXConstructorDecl" ? "constructor" : "function", mangledName: child.mangledName };

          if(entry.kind === "function") {
            entry.static = child.storageClass === "static";
            if(isConst) entry.const = true;
            if(child.virtual) entry.virtual = true;
            if(child.pure) entry.pure = true;
          } else {
            delete description.returns;
          }

          Object.assign(entry, description);
          (entry.kind === "constructor" ? cls.constructors : cls.methods).push(entry);

          // The parameter types as the AST and, with typedefs resolved, as
          // clang's vtable dump spell them, to tell overloads apart.
          if(entry.kind === "function") {
            const types = (child.inner || []).filter(p => p.kind === "ParmVarDecl").map(p => p.type || {});

            sigs.set(entry, [types.map(t => t.qualType || ""), types.map(t => t.desugaredQualType || t.qualType || "")]);
          }
          break;
        }
      }
    }

    if(layout && layout.vtableIndices) assignVtableSlots(cls, layout.vtableIndices, sigs);
    ir.warnings.push(...unslottedVirtuals(cls, !!(layout && layout.vtableIndices)));

    ir.classes.push(cls);
  }

  return ir;
}

/* --- intermediate format (IR) --------------------------------------------- */

/* the IR: what the clang AST is condensed to, and all generators read.
 * the function entries are shaped like the symbol specs of dlopen().
 *
 *   key       holds
 *   version   the IR format, 2; --from-ir refuses another
 *   methods   functions, one entry per overload
 *   fields    exported variables and constants
 *   enums     enums with their constants
 *   structs   C structs and unions
 *   classes   C++ classes, and structs with methods or bases
 *   typedefs  typedef and using aliases
 *   skipped   declarations that could not be bound: { name, reason }
 *   warnings  bound, but not as expected: { name, reason }; a virtual
 *             method with no vtable slot is one (older IR files have none)
 *   byValue   struct name -> member types, for structs passed by value
 *   source    how the IR was made, for the generated file's header
 *
 * `methods`: the spelling of args and returns is that of the symbol specs
 * of dlopen() and CFunction.
 *
 * ```js
 * { name: "geom_move", kind: "function",
 *   args: ["s: shape *", "dx: f64"],  // "name: type", an FFIType name
 *   returns: "i32",
 *   variadic: true,                   // only for a variadic function(C or C++)
 *   enums: ["0:0x5e10..."] }          // ids of the enums it uses
 * ```
 *
 * `arity` is only there when `args` is missing or empty and the arity is
 * above 0. the generator always lists `args`, so it never writes it.
 *
 * `fields`: variables and constants.
 *
 * ```js
 * { name: "pi", type: "f64", cType: "const double", const: true,
 *   value: 3.14 }  // value only for constants that have one
 * ```
 *
 * `enums`: { id, name, kind: "enum", fields: [{ name, type: "number",
 * value }] }
 *
 * `typedefs`: typedef and using aliases.
 *
 *   name      qualified
 *   kind      "typedef" or "using"
 *   type      the FFIType name, else the C type
 *   cType     as written
 *   resolved  the canonical type, when it differs
 *   record    the struct it names
 *   size      in bytes
 *
 * `structs`: C structs and unions.
 *
 *   name, type   type is "struct" or "union"
 *   size, align  in bytes; null where unknown
 *   line         source line; null where unknown
 *   methods      always empty (a struct with methods is a class)
 *   fields       see below
 *   packed?      the struct is packed
 *   typedefs?    names that alias it
 *
 * a field of a struct or class:
 *
 * ```js
 * { name: "len", type: "size_t",  // the C type as written
 *   offset: 8, size: 8,           // bytes; null without a clang layout
 *   ffi: "u64" }                  // what the ffi module makes of it
 * ```
 *
 * a bitfield also has `bits`; its `offset` and `size` are those of the
 * storage unit, and `bitOffset` counts from that unit's first bit.
 * sizes and offsets come from clang's record layouts (runLayoutDump()).
 *
 * `classes`: like `structs`, plus:
 *
 *   name            qualified, "ns::Class"
 *   type            "class" or "struct"
 *   abstract?       has a pure virtual method
 *   polymorphic?    has a vtable
 *   final?          declared `final`: nothing overrides it
 *   bases           [{ name, access, virtual? }]
 *   constructors    kind "constructor", the complete-object (C1)
 *                   mangledName, no `returns`; none if abstract
 *   methods         see below
 *   destructor?     { mangledName, virtual?, vtableSlot? }
 *
 * only public members are listed. a static field has `static: true` and
 * a `mangledName` instead of an offset and size.
 *
 * a method of a class is a `methods` entry plus:
 *
 *   mangledName  what dlsym() needs
 *   static       no `this`
 *   const?, virtual?, pure?
 *   vtableSlot?  vptr[n], see doc/internals/cxx-virtual-dispatch.md
 *
 * its `args` do not list `this`.
 */
export function newIR() {
  return { version: 2, methods: [], fields: [], enums: [], structs: [], classes: [], typedefs: [], defines: [], skipped: [], warnings: [] };
}

/* Merges `from` into `into`, keeping the first declaration of a name (a
 * variable declared without a value is upgraded by a later one with it). */
export function mergeIR(into, from) {
  const add = (list, items, key) => {
    const id = typeof key === "function" ? key : x => x[key];
    const have = new Set(list.map(id));
    for(const item of items) if(!have.has(id(item))) (have.add(id(item)), list.push(item));
  };

  for(const f of from.fields) {
    const have = into.fields.find(x => x.name === f.name);
    if(have && have.value === undefined && f.value !== undefined) have.value = f.value;
  }

  add(into.methods, from.methods, m => m.mangledName || m.name);
  add(into.fields, from.fields, "name");
  add(into.enums, from.enums, "id");
  add(into.structs, from.structs, "name");
  add(into.classes, from.classes, "name");
  add(into.typedefs, from.typedefs, "name");
  into.defines = into.defines || [];
  add(into.defines, from.defines || [], "name");
  add(into.skipped, from.skipped, "name");
  into.warnings = into.warnings || [];
  add(into.warnings, from.warnings || [], "name");
  return into;
}

function isConstType(qualType) {
  const t = qualType.trim();
  return /(^|[\s*])const$/.test(t) || (!t.includes("*") && /^const\b/.test(t));
}

/* Evaluates the literal initializer of a constant variable, or undefined if
 * it is anything but a (possibly negated) number/character/string literal. */
function constValue(node) {
  switch (node.kind) {
    case "IntegerLiteral":
    case "FloatingLiteral":
    case "CharacterLiteral":
    case "ConstantExpr": {
      const n = Number(node.value);
      return node.value !== undefined && Number.isFinite(n) ? n : node.inner ? constValue(node.inner[0]) : undefined;
    }
    case "StringLiteral":
      try {
        return JSON.parse(node.value);
      } catch(e) {
        return undefined;
      }
    case "ImplicitCastExpr":
    case "ParenExpr":
      return node.inner ? constValue(node.inner[0]) : undefined;
    case "UnaryOperator": {
      const v = node.inner ? constValue(node.inner[0]) : undefined;
      return typeof v !== "number" ? undefined : node.opcode === "-" ? -v : node.opcode === "+" ? v : undefined;
    }
  }
  return undefined;
}

/* record node id -> every (qualified) typedef name wrapping it
 * (`typedef struct {..} T;`) */
export function collectRecordTypedefs(root) {
  const names = {};

  walkDecls(root.inner, (node, scope) => {
    if(node.kind !== "TypedefDecl") return;

    const owned = ownedTag(node);

    if(owned && (owned.kind === "RecordDecl" || owned.kind === "CXXRecordDecl")) (names[owned.id] = names[owned.id] || []).push(scope + node.name);
  });

  return names;
}

/* --- code generation ----------------------------------------------------- */

function ownedTag(node) {
  for(const c of node.inner || []) {
    if(c.kind === "ElaboratedType") return c.ownedTagDecl;
    if(c.kind === "RecordType" || c.kind === "EnumType") return c.isTagOwned ? c.decl : undefined;
  }
}

/* clang >= 22 prints `Kind` for geo::Kind: fill in desugaredQualType */
export function qualifyNames(root) {
  const known = new Set();
  const NAMED = /^(EnumDecl|RecordDecl|CXXRecordDecl)$/;
  const SCOPE = /^(NamespaceDecl|RecordDecl|CXXRecordDecl)$/;
  const visit = (nodes, scope, fn) => {
    for(const n of nodes || []) {
      fn(n, scope);
      visit(n.inner, SCOPE.test(n.kind) && n.name ? scope.concat(n.name) : scope, fn);
    }
  };
  const fix = (type, scope) => {
    const m = type && /^(const )?([\w:]+)$/.exec(type.desugaredQualType || type.qualType);
    if(!m) return;
    for(let i = scope.length; i > 0; i--) {
      const q = scope.slice(0, i).join("::") + "::" + m[2];
      if(known.has(q)) return void (type.desugaredQualType = (m[1] || "") + q);
    }
  };

  visit(root.inner, [], (n, s) => NAMED.test(n.kind) && n.name && known.add(s.concat(n.name).join("::")));
  visit(root.inner, [], (n, s) => {
    // anonymous `typedef union {..} un;`: clang 18 desugars to `un`
    const tag = n.kind === "TypedefDecl" && (n.inner || []).find(c => c.kind === "RecordType");
    if(tag && !tag.decl.name && !n.type.desugaredQualType) n.type.desugaredQualType = n.name;
    if(/^(ParmVarDecl|FieldDecl|VarDecl|TypedefDecl|TypeAliasDecl)$/.test(n.kind)) fix(n.type, s);
    for(const b of n.bases || []) fix(b.type, n.name ? s.concat(n.name) : s);
  });
}
