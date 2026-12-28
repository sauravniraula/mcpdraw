//! Turns what Apple's PDF renderer draws wrongly into pictures.
//!
//! Preview, Quick Look, Safari and printing on a Mac apply the scale of a page twice to a soft mask, which cuts off what
//! it is on. Masks need one in a PDF, and so do gradients that can be seen through and some clip paths. `krilla_svg` makes
//! a picture of everything that has a filter, so these parts get one that does nothing. The rest stays sharp at any size.

use super::{fonts::Fonts, parse, Source};
use resvg::usvg::{self, roxmltree, tiny_skia_path::Rect, BlendMode, FillRule, Group, ImageKind, Node, Paint, Transform};
use std::collections::HashMap;

/// The area that a part covers, in the units around it, and how it blends with what is beneath.
struct Part {
    area: Rect,
    blend: BlendMode,
}

pub fn flatten(svg: String, fonts: &Fonts) -> Result<String, String> {
    let mut parts = HashMap::new();
    {
        let source = Source::new(&svg)?;
        let tree = parse(&source.tagged, fonts)?;
        let page = Rect::from_xywh(0.0, 0.0, tree.size().width(), tree.size().height()).ok_or("The drawing has no size.")?;
        collect(tree.root(), page, &mut parts);
    }
    if parts.is_empty() {
        return Ok(svg);
    }
    let doc = roxmltree::Document::parse(&svg).map_err(|e| format!("The drawing could not be read: {e}"))?;
    let (mut out, mut done) = (String::with_capacity(svg.len() + parts.len() * 300), 0);
    for (i, node) in doc.descendants().filter(roxmltree::Node::is_element).enumerate() {
        let range = node.range();
        // One inside another is part of that picture already.
        let (true, Some(part)) = (range.start >= done, parts.get(&Source::id(node))) else { continue };
        let (a, id) = (part.area, format!("page-flat-{i}"));
        out.push_str(&svg[done..range.start]);
        out.push_str(&format!(
            r#"<g style="mix-blend-mode:{}"><filter id="{id}" filterUnits="userSpaceOnUse" x="{}" y="{}" width="{}" height="{}" color-interpolation-filters="sRGB"><feOffset/></filter><g filter="url(#{id})">{}</g></g>"#,
            part.blend, a.x(), a.y(), a.width(), a.height(), &svg[range.clone()],
        ));
        done = range.end;
    }
    out.push_str(&svg[done..]);
    Ok(out)
}

/// Finds the outermost parts that need it.
fn collect(group: &Group, page: Rect, out: &mut HashMap<String, Part>) {
    for node in group.children() {
        let whole = needs_mask(node) || matches!(node, Node::Group(g) if is_one_element(g) && any(g));
        if let (false, Node::Group(g)) = (whole, node) {
            if g.filters().is_empty() {
                collect(g, page, out);
            }
        }
        if !whole {
            continue;
        }
        let (b, blend) = match node {
            Node::Group(g) => (g.abs_layer_bounding_box().to_rect(), g.blend_mode()),
            _ => (node.abs_stroke_bounding_box(), BlendMode::Normal),
        };
        if let (Some(area), Some(id)) = (around(b, page, group.abs_transform()), id_of(node)) {
            out.insert(id.to_owned(), Part { area, blend });
        }
    }
}

/// `usvg` puts a shape with a transform, mask or clip path into a group without a name, where the shape has the name. For
/// a picture the group has the name, and what is inside has none.
fn is_one_element(group: &Group) -> bool {
    let named = group.children().iter().filter(|n| id_of(n).is_some()).count();
    if group.id().is_empty() { named == 1 } else { named == 0 }
}

/// What shows of an area on the page, with a little room for soft edges, in the units of what it is in.
fn around(b: Rect, page: Rect, units: Transform) -> Option<Rect> {
    let (left, top) = (b.left().max(page.left()) - 1.0, b.top().max(page.top()) - 1.0);
    let (right, bottom) = (b.right().min(page.right()) + 1.0, b.bottom().min(page.bottom()) + 1.0);
    Rect::from_ltrb(left, top, right, bottom)?.transform(units.invert()?)
}

/// The name of the element that something was made of.
fn id_of(node: &Node) -> Option<&str> {
    match node {
        n if !n.id().is_empty() => Some(n.id()),
        Node::Group(g) => g.children().iter().find_map(id_of),
        _ => None,
    }
}

fn needs_mask(node: &Node) -> bool {
    match node {
        Node::Path(p) => p.fill().is_some_and(|f| fades(f.paint())) || p.stroke().is_some_and(|s| fades(s.paint())),
        Node::Group(g) => g.filters().is_empty() && (g.mask().is_some() || g.clip_path().is_some_and(|c| !is_simple(c))),
        Node::Image(i) => matches!(i.kind(), ImageKind::SVG(tree) if any(tree.root())),
        Node::Text(_) => false,
    }
}

/// Whether something in a picture needs it. Pictures are only ever turned into one as a whole.
fn any(group: &Group) -> bool {
    group.filters().is_empty() && group.children().iter().any(|n| needs_mask(n) || matches!(n, Node::Group(g) if any(g)))
}

fn fades(paint: &Paint) -> bool {
    let stops = match paint {
        Paint::LinearGradient(g) => g.stops(),
        Paint::RadialGradient(g) => g.stops(),
        _ => return false,
    };
    stops.iter().any(|s| s.opacity().get() < 1.0)
}

/// Whether `krilla_svg` writes a clip path as one of the PDF, for which it has the same conditions.
fn is_simple(clip: &usvg::ClipPath) -> bool {
    fn plain(group: &Group) -> bool {
        group.children().iter().all(|n| !matches!(n, Node::Group(g) if g.clip_path().is_some() || !plain(g)))
    }
    fn rules(group: &Group, out: &mut Vec<FillRule>) {
        for node in group.children() {
            match node {
                Node::Path(p) => out.extend(p.fill().map(|f| f.rule())),
                Node::Text(t) => rules(t.flattened(), out),
                Node::Group(g) => rules(g, out),
                Node::Image(_) => {}
            }
        }
    }
    let mut found = Vec::new();
    rules(clip.root(), &mut found);
    plain(clip.root()) && (found.iter().all(|r| *r == FillRule::NonZero) || found.len() == 1)
}
