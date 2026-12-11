#![feature(rustc_private)]
#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

// Built only for CI/development with the pinned toolchain's rustc-dev component.
// HIR retains resolved intermediate modules even when the final item is a re-export.
extern crate rustc_driver;
extern crate rustc_hir;
extern crate rustc_interface;
extern crate rustc_middle;
extern crate rustc_span;

use rustc_hir::{
    Expr, ExprKind, HirId, Item, ItemKind, Node, Pat, PatKind, Path, PathSegment, UseKind, UseTree,
    def::{DefKind, Res},
    intravisit,
};
use rustc_middle::{
    hir::nested_filter,
    middle::resolve::ModChild,
    ty::{self, TyCtxt},
};
use rustc_span::{
    Span,
    def_id::{CRATE_DEF_ID, CRATE_DEF_INDEX, DefId, LOCAL_CRATE, LocalDefId},
    hygiene::{ExpnKind, LocalExpnId},
    kw,
};
use std::{collections::HashSet, process::ExitCode};

const MODULES: [&str; 13] = [
    "attachments",
    "auth",
    "blobs",
    "channels",
    "messages",
    "realtime",
    "fukulow_api",
    "fukulow_client_core",
    "database",
    "shutdown",
    "observability",
    "bot",
    "server",
];
const ALLOWED_EDGES: [(&str, &str); 27] = [
    ("realtime", "messages"),
    ("realtime", "channels"),
    ("realtime", "auth"),
    ("messages", "channels"),
    ("messages", "auth"),
    ("channels", "auth"),
    ("messages", "fukulow_api"),
    ("realtime", "fukulow_api"),
    ("fukulow_client_core", "fukulow_api"),
    ("bot", "fukulow_client_core"),
    ("bot", "fukulow_api"),
    ("attachments", "database"),
    ("attachments", "auth"),
    ("attachments", "channels"),
    ("attachments", "messages"),
    ("attachments", "blobs"),
    ("attachments", "shutdown"),
    ("auth", "database"),
    ("channels", "database"),
    ("messages", "database"),
    ("realtime", "database"),
    ("messages", "shutdown"),
    ("realtime", "shutdown"),
    ("auth", "observability"),
    ("channels", "observability"),
    ("messages", "observability"),
    ("realtime", "observability"),
];

fn configured_edges() -> Result<Vec<(String, String)>, String> {
    if std::env::var_os("MODULE_DIRECTION_EDGES").is_some() {
        // Only the fixture harness builds this variant. No runtime flag or
        // environment variable can enable injection in the production driver.
        #[cfg(module_direction_fixture)]
        {
            let value = std::env::var("MODULE_DIRECTION_EDGES")
                .map_err(|_| "MODULE_DIRECTION_EDGES must be UTF-8")?;
            if value.is_empty() {
                return Ok(Vec::new());
            }
            return value
                .split(',')
                .map(|edge| {
                    edge.split_once("->")
                        .map(|(from, to)| (from.trim().to_owned(), to.trim().to_owned()))
                        .ok_or_else(|| format!("invalid edge {edge:?}; expected from->to"))
                })
                .collect();
        }
        #[cfg(not(module_direction_fixture))]
        return Err("MODULE_DIRECTION_EDGES is only supported by the fixture driver".to_owned());
    }
    Ok(ALLOWED_EDGES
        .iter()
        .map(|(from, to)| ((*from).to_owned(), (*to).to_owned()))
        .collect())
}

fn edge_table() -> Result<HashSet<(usize, usize)>, String> {
    let mut allowed = HashSet::new();
    let mut incoming = [0; MODULES.len()];
    for (from, to) in configured_edges()? {
        let node = |name: &str| {
            MODULES
                .iter()
                .position(|module| *module == name)
                .ok_or_else(|| format!("unknown node {name:?} in edge {from}->{to}"))
        };
        let (source, target) = (node(&from)?, node(&to)?);
        if source == target {
            return Err(format!("self-edge {from}->{to}"));
        }
        if !allowed.insert((source, target)) {
            return Err(format!("duplicate edge {from}->{to}"));
        }
        incoming[target] += 1;
    }
    let mut ready: Vec<_> = (0..MODULES.len()).filter(|&i| incoming[i] == 0).collect();
    let mut visited = 0;
    while let Some(source) = ready.pop() {
        visited += 1;
        for &(from, to) in &allowed {
            if from == source {
                incoming[to] -= 1;
                if incoming[to] == 0 {
                    ready.push(to);
                }
            }
        }
    }
    if visited != MODULES.len() {
        return Err("cycle in allowed-edge table".to_owned());
    }
    Ok(allowed)
}

fn node_index(name: &str) -> Option<usize> {
    MODULES.iter().position(|module| *module == name)
}

struct Check {
    allowed: HashSet<(usize, usize)>,
}

impl rustc_driver::Callbacks for Check {
    fn after_analysis<'tcx>(
        &mut self,
        _: &rustc_interface::interface::Compiler,
        tcx: TyCtxt<'tcx>,
    ) -> rustc_driver::Compilation {
        let mut visitor = Direction {
            tcx,
            allowed: self.allowed.clone(),
            modules: vec![(tcx.hir_root_module().spans.inner_span, CRATE_DEF_ID)],
            reported: HashSet::new(),
            imports: Vec::new(),
            aliases: HashSet::new(),
        };
        tcx.hir_walk_toplevel_module(&mut visitor);
        visitor.macros();
        rustc_driver::Compilation::Continue
    }
}

struct Direction<'tcx> {
    tcx: TyCtxt<'tcx>,
    allowed: HashSet<(usize, usize)>,
    modules: Vec<(Span, LocalDefId)>,
    reported: HashSet<(Span, usize, usize)>,
    imports: Vec<(Span, String, DefId, bool)>,
    aliases: HashSet<(LocalDefId, LocalDefId)>,
}

impl<'tcx> Direction<'tcx> {
    fn module_index(&self, mut id: DefId) -> Option<usize> {
        let crate_name = self.tcx.crate_name(id.krate);
        match crate_name.as_str() {
            "fukulow_load_bot" => return node_index("bot"),
            "fukulow_api" | "fukulow_client_core" => return node_index(crate_name.as_str()),
            _ => {}
        }
        // Domain modules in the server retain their identity across crate boundaries.
        // Unrelated dependency crates are outside this graph.
        if !id.is_local() && crate_name.as_str() != "fukulow_server" {
            return None;
        }
        while let Some(parent) = self.tcx.opt_parent(id) {
            if parent.is_crate_root() {
                if self.tcx.def_kind(id) != rustc_hir::def::DefKind::Mod {
                    return None;
                }
                return MODULES
                    .iter()
                    .position(|name| self.tcx.item_name(id).as_str() == *name);
            }
            id = parent;
        }
        None
    }

    fn reference(&mut self, owner: LocalDefId, res: Res, span: Span) {
        if let Res::Def(_, target) = res {
            self.edge(owner, target, span);
            // Type aliases keep their own DefId, unlike use re-exports. Follow
            // their HIR paths with the caller's owner, retaining intermediate
            // module references that would disappear from the expanded type.
            if self.tcx.def_kind(target) == DefKind::TyAlias
                && let Some(local) = target.as_local()
                && self.aliases.insert((owner, local))
                && let Node::Item(item) = self.tcx.hir_node_by_def_id(local)
            {
                intravisit::Visitor::visit_item(
                    &mut AliasPaths {
                        direction: self,
                        owner,
                        span,
                    },
                    item,
                );
            } else if self.tcx.def_kind(target) == DefKind::TyAlias && !target.is_local() {
                // External aliases have no local HIR. Metadata exposes their
                // expanded type, including alias chains and generic containers.
                self.inferred_type(
                    owner,
                    self.tcx
                        .type_of(target)
                        .instantiate_identity()
                        .skip_normalization(),
                    span,
                );
            }
        }
    }

    fn edge(&mut self, owner: LocalDefId, target: DefId, span: Span) {
        let owner = owner.to_def_id();
        let owner_crate = self.tcx.crate_name(owner.krate);
        let target_crate = self.tcx.crate_name(target.krate);
        // Composition roots are exempt from domain edges, but bot/server isolation
        // applies to the whole crates.
        let nodes = match (owner_crate.as_str(), target_crate.as_str()) {
            ("fukulow_load_bot", "fukulow_server") => (node_index("bot"), node_index("server")),
            ("fukulow_server", "fukulow_load_bot") => (node_index("server"), node_index("bot")),
            _ => (self.module_index(owner), self.module_index(target)),
        };
        if let (Some(from), Some(to)) = nodes
            && from != to
            && !self.allowed.contains(&(from, to))
            && self.reported.insert((span, from, to))
        {
            self.tcx.dcx().span_err(
                span,
                format!(
                    "module direction: {} must not reference {} ({})",
                    MODULES[from],
                    MODULES[to],
                    self.tcx.def_path_str(target),
                ),
            );
        }
    }

    fn inferred_type(&mut self, owner: LocalDefId, ty: ty::Ty<'tcx>, span: Span) {
        if self.module_index(owner.to_def_id()).is_none()
            && self.tcx.crate_name(LOCAL_CRATE).as_str() != "fukulow_server"
        {
            return;
        }
        // Walk type arguments and structural types, never nominal ADT fields.
        // AppState and root wrappers stay opaque; generic DI bodies retain T.
        for argument in ty.walk() {
            if let Some(ty) = argument.as_type()
                && let ty::Adt(definition, _) = ty.kind()
            {
                self.edge(owner, definition.did(), span);
            }
        }
    }

    fn module_at(&self, span: Span) -> Option<LocalDefId> {
        self.modules
            .iter()
            .filter(|(module, _)| module.ctxt() == span.ctxt() && module.contains(span))
            .min_by_key(|(module, _)| module.hi() - module.lo())
            .map(|(_, id)| *id)
    }

    fn macros(&mut self) {
        // An empty expansion leaves no HIR nodes. Enumerate every completed local
        // expansion, not just contexts reachable from HIR spans. Reserving a final
        // ID gives the exclusive upper bound; that empty sentinel is never read.
        let end = LocalExpnId::fresh_empty().as_u32();
        for index in 1..end {
            let data = LocalExpnId::from_u32(index).expn_data();
            let Some(target) = data.macro_def_id else {
                continue;
            };
            let mut context = data.clone();
            let owner = loop {
                if context.is_root() {
                    break None;
                }
                if let Some(owner) = self
                    .module_at(context.call_site)
                    .or_else(|| self.module_at(context.call_site.source_callsite()))
                {
                    break Some(owner);
                }
                // include!() can introduce a file whose spans are outside the
                // enclosing module. Its parent expansion retains the call site.
                context = context.parent.expn_data();
            };
            let Some(owner) = owner else {
                self.tcx.dcx().span_err(
                    data.call_site,
                    "module direction: cannot locate macro invocation module",
                );
                continue;
            };
            self.edge(owner, target, data.call_site);
            if let ExpnKind::Macro(_, name) = data.kind {
                self.macro_path(owner, name.as_str(), data.call_site);
            }
        }
    }

    fn macro_path(&mut self, owner: LocalDefId, path: &str, span: Span) {
        // Expansion data retains the written macro path, while macro_def_id gives
        // the final resolution. Also check module prefixes: a higher module may
        // re-export a macro defined in an otherwise permitted lower module.
        let mut module = owner.to_def_id();
        let mut first = true;
        let absolute = path.starts_with("::");
        let mut segments = path.split("::").peekable();
        while let Some(segment) = segments.next() {
            match segment {
                "crate" => module = CRATE_DEF_ID.to_def_id(),
                "$crate" => {
                    module = span
                        .ctxt()
                        .outer_expn_data()
                        .macro_def_id
                        .map(|id| DefId {
                            krate: id.krate,
                            index: CRATE_DEF_INDEX,
                        })
                        .unwrap_or(CRATE_DEF_ID.to_def_id());
                }
                "self" => (),
                "super" => {
                    module = self.tcx.opt_parent(module).unwrap_or(module);
                }
                "" => {
                    module = CRATE_DEF_ID.to_def_id();
                    continue;
                }
                name => {
                    if segments.peek().is_none() {
                        return;
                    }
                    if first
                        && !absolute
                        && let Some((_, _, target, _)) = self
                            .imports
                            .iter()
                            .filter(|(scope, alias, _, _)| {
                                alias == name && scope.ctxt() == span.ctxt() && scope.contains(span)
                            })
                            .min_by_key(|(scope, _, _, glob)| (scope.hi() - scope.lo(), *glob))
                    {
                        module = *target;
                        self.edge(owner, module, span);
                        first = false;
                        continue;
                    }
                    let mut scope = module;
                    let child = loop {
                        let found = self
                            .children(scope)
                            .iter()
                            .find(|child| {
                                child.ident.name.as_str() == name
                                    && matches!(
                                        child.res,
                                        Res::Def(rustc_hir::def::DefKind::Mod, _)
                                    )
                            })
                            .map(|child| child.res);
                        if found.is_some() || !first {
                            break found;
                        }
                        let Some(parent) = self.tcx.opt_parent(scope) else {
                            break None;
                        };
                        scope = parent;
                    };
                    let Some(Res::Def(_, id)) = child else {
                        if first
                            && let Some(krate) = self.tcx.crates(()).iter().copied().find(|krate| {
                                self.tcx.crate_name(*krate).as_str() == name
                                    || self
                                        .tcx
                                        .sess
                                        .opts
                                        .externs
                                        .get(name)
                                        .and_then(|entry| entry.files())
                                        .is_some_and(|mut files| {
                                            files.any(|file| {
                                                self.tcx.crate_extern_paths(*krate).iter().any(
                                                    |path| {
                                                        path == file.original()
                                                            || path == file.canonicalized()
                                                    },
                                                )
                                            })
                                        })
                            })
                        {
                            module = DefId {
                                krate,
                                index: CRATE_DEF_INDEX,
                            };
                            self.edge(owner, module, span);
                            first = false;
                            continue;
                        }
                        if first
                            && (self.tcx.sess.opts.externs.get(name).is_some()
                                || matches!(name, "std" | "core" | "alloc" | "proc_macro"))
                        {
                            return;
                        }
                        self.tcx.dcx().span_err(
                            span,
                            format!("module direction: cannot resolve macro module prefix {name}"),
                        );
                        return;
                    };
                    self.edge(owner, id, span);
                    module = id;
                }
            }
            first = false;
        }
    }

    fn children(&self, module: DefId) -> &'tcx [ModChild] {
        if let Some(local) = module.as_local() {
            self.tcx.module_children_local(local)
        } else {
            self.tcx.module_children(module)
        }
    }

    fn import_scope(&self, id: HirId) -> Span {
        self.tcx
            .hir_parent_iter(id)
            .find_map(|(_, node)| match node {
                Node::Block(block) => Some(block.span),
                Node::Item(Item {
                    kind: ItemKind::Mod(_, module),
                    ..
                }) => Some(module.spans.inner_span),
                _ => None,
            })
            .unwrap_or(self.tcx.hir_root_module().spans.inner_span)
    }

    fn trace_use(
        &mut self,
        tree: &UseTree<'tcx>,
        owner: LocalDefId,
        scope: Span,
        parent_span: Option<Span>,
        segments: &mut Vec<&'tcx PathSegment<'tcx>>,
    ) {
        let path = tree.prefix;
        let parent_len = segments.len();
        segments.extend(path.segments);

        // Rust 1.100 stores each group prefix once. Rebuild the path of
        // each import that the flattened HIR used to expose.
        let span = parent_span.map_or(path.span, |span| span.to(path.span));
        if let UseKind::Nested { items } = tree.kind
            && !items.is_empty()
        {
            for (child, _, def_id) in items {
                self.trace_use(child, *def_id, scope, Some(span), segments);
            }
            segments.truncate(parent_len);
            return;
        }

        let mut resolved = path.res;
        let mut import_segments = segments.as_slice();
        let mut diagnostic_span = path.span;
        match tree.kind {
            UseKind::Single(ident) => {
                // A nested `self` can survive lowering and use its parent's name.
                let mut alias = ident.name;
                if let [.., parent, last] = import_segments
                    && last.ident.name == kw::SelfLower
                {
                    import_segments = &import_segments[..import_segments.len() - 1];
                    if alias == kw::SelfLower {
                        alias = parent.ident.name;
                    }
                }
                if let Some(Res::Def(DefKind::Mod, target)) = resolved.type_ns {
                    self.imports.push((scope, alias.to_string(), target, false));
                }
            }
            UseKind::Glob => {
                if let Some(Res::Def(DefKind::Mod, target)) = resolved.type_ns {
                    for child in self.children(target) {
                        if let Res::Def(DefKind::Mod, target) = child.res {
                            self.imports
                                .push((scope, child.ident.name.to_string(), target, true));
                        }
                    }
                }
            }
            UseKind::Nested { .. } => {
                // Empty groups resolve their prefix without binding a name.
                // HIR keeps that resolution on the last segment.
                diagnostic_span = span;
                resolved = Default::default();
                resolved.type_ns = match import_segments {
                    [] => None,
                    [only] if only.ident.name == kw::PathRoot => None,
                    [.., last] => Some(last.res),
                };
            }
        }
        // The first resolution for an edge wins when namespaces share a span.
        for res in [resolved.value_ns, resolved.type_ns, resolved.macro_ns]
            .into_iter()
            .flatten()
        {
            self.reference(owner, res, diagnostic_span);
        }
        for segment in import_segments {
            self.reference(owner, segment.res, segment.ident.span);
        }
        if !resolved.is_empty() {
            for segment in import_segments {
                intravisit::Visitor::visit_path_segment(self, segment);
            }
        }
        segments.truncate(parent_len);
    }
}

struct AliasPaths<'a, 'tcx> {
    direction: &'a mut Direction<'tcx>,
    owner: LocalDefId,
    span: Span,
}

impl<'tcx> intravisit::Visitor<'tcx> for AliasPaths<'_, 'tcx> {
    fn visit_path(&mut self, path: &Path<'tcx>, _: HirId) {
        self.direction.reference(self.owner, path.res, self.span);
        for segment in path.segments {
            self.direction.reference(self.owner, segment.res, self.span);
        }
        intravisit::walk_path(self, path);
    }
}

impl<'tcx> intravisit::Visitor<'tcx> for Direction<'tcx> {
    type NestedFilter = nested_filter::All;

    fn maybe_tcx(&mut self) -> TyCtxt<'tcx> {
        self.tcx
    }

    fn visit_item(&mut self, item: &'tcx Item<'tcx>) {
        if let ItemKind::Mod(_, module) = &item.kind {
            self.modules
                .push((module.spans.inner_span, item.owner_id.def_id));
        }
        if let ItemKind::ExternCrate(original, ident) = &item.kind
            && let Some(krate) = self
                .tcx
                .extern_mod_stmt_cnum(item.owner_id.def_id)
                .or_else(|| {
                    original
                        .is_some_and(|name| name.as_str() == "self")
                        .then_some(LOCAL_CRATE)
                })
        {
            self.imports.push((
                self.import_scope(item.hir_id()),
                ident.name.to_string(),
                DefId {
                    krate,
                    index: CRATE_DEF_INDEX,
                },
                false,
            ));
        }
        intravisit::walk_item(self, item);
    }

    fn visit_path(&mut self, path: &Path<'tcx>, id: HirId) {
        let owner = id.owner.def_id;
        self.reference(owner, path.res, path.span);
        for segment in path.segments {
            self.reference(owner, segment.res, segment.ident.span);
        }
        intravisit::walk_path(self, path);
    }

    fn visit_use(&mut self, tree: &'tcx UseTree<'tcx>, id: HirId, def_id: LocalDefId) {
        self.trace_use(tree, def_id, self.import_scope(id), None, &mut Vec::new());
    }

    fn visit_expr(&mut self, expression: &'tcx Expr<'tcx>) {
        let owner = expression.hir_id.owner.def_id;
        // Struct field array lengths and enum discriminants sit in owners without
        // a body; rustc's typeck ICEs on them. Paths inside are still visited.
        if self.tcx.hir_maybe_body_owned_by(owner).is_none() {
            intravisit::walk_expr(self, expression);
            return;
        }
        let typeck = self.tcx.typeck(owner);
        // HIR also visits type-level constants (e.g. signature array lengths)
        // that have no expression type in this owner's body results.
        if let Some(ty) = typeck.expr_ty_opt(expression) {
            self.inferred_type(owner, ty, expression.span);
            let adjusted = typeck.expr_ty_adjusted(expression);
            if adjusted != ty {
                self.inferred_type(owner, adjusted, expression.span);
            }
        }
        // Field access has no type-dependent DefId. Use rustc's adjusted
        // receiver and field index, including built-in/custom autoderef.
        if let ExprKind::Field(base, _) = expression.kind
            && let ty::Adt(definition, _) = typeck.expr_ty_adjusted(base).kind()
        {
            let index = typeck.field_index(expression.hir_id);
            self.edge(
                owner,
                definition.non_enum_variant().fields[index].did,
                expression.span,
            );
        }
        // Associated functions and inferred method/operator calls can resolve to
        // an impl in a higher module even when the receiver type is lower-level.
        if let Some(target) = typeck.type_dependent_def_id(expression.hir_id) {
            self.edge(owner, target, expression.span);
        }
        intravisit::walk_expr(self, expression);
    }

    fn visit_pat(&mut self, pattern: &'tcx Pat<'tcx>) {
        if let PatKind::Binding(..) = pattern.kind {
            let owner = pattern.hir_id.owner.def_id;
            self.inferred_type(owner, self.tcx.typeck(owner).pat_ty(pattern), pattern.span);
        }
        intravisit::walk_pat(self, pattern);
    }
}

fn main() -> ExitCode {
    let allowed = match edge_table() {
        Ok(allowed) => allowed,
        Err(error) => {
            eprintln!("module direction: {error}");
            return ExitCode::FAILURE;
        }
    };
    // Export the validated table for the exhaustive fixture matrices.
    if std::env::args().nth(1).as_deref() == Some("--print-module-direction-table") {
        println!("{}", MODULES.join(","));
        let mut edges: Vec<_> = allowed.iter().copied().collect();
        edges.sort_unstable();
        for (from, to) in edges {
            println!("{}->{}", MODULES[from], MODULES[to]);
        }
        return ExitCode::SUCCESS;
    }
    // RUSTC_WORKSPACE_WRAPPER receives the real rustc executable as argv[1].
    let mut args: Vec<_> = std::env::args().collect();
    if args.get(1).is_some_and(|arg| !arg.starts_with('-')) {
        args.remove(0);
    }
    rustc_driver::catch_with_exit_code(|| rustc_driver::run_compiler(&args, &mut Check { allowed }))
}
