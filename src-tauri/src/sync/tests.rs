use super::client::CloudFile;
use super::*;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::{Method, Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use places::Look;
use std::fs;
use std::io::Write;

const WS: &str = "team";
type Tree = BTreeMap<String, String>;

fn sha(data: &[u8]) -> String {
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

fn tree<const N: usize>(files: [(&str, &str); N]) -> Tree {
    files.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

// ---- A server with the rules of cloud/src/files.ts, in memory

#[derive(Default)]
struct Cloud {
    url: String,
    seq: u64,
    next: u64,
    files: BTreeMap<String, (CloudFile, Vec<u8>)>,
    /// Everything that was ever stored.
    history: HashSet<String>,
    roles: HashMap<(String, String), String>,
    names: HashMap<String, String>,
    tokens: HashMap<String, String>,
    offline: bool,
    /// What happens to the next requests whose method and path contain this: the answer gets lost, or an error code.
    faults: Vec<(String, Option<&'static str>)>,
    /// Requests that changed something.
    writes: Vec<String>,
    asked: usize,
    /// Answers of the token route, and where the browser is sent.
    device: VecDeque<Value>,
    polled: Vec<Instant>,
    link: Option<String>,
    /// People have it open, and the room ends every version with this.
    room: Option<(String, String)>,
    /// Happens while a content is on its way.
    meanwhile: Option<Box<dyn FnOnce() + Send>>,
    /// Workspaces made by the app: id and slug.
    slugs: Vec<(String, String)>,
    /// Somebody else writes this to a file at the moment it is asked to be deleted.
    late: Option<&'static str>,
}

struct Server(Arc<Mutex<Cloud>>, tokio::task::JoinHandle<()>);

impl Drop for Server {
    fn drop(&mut self) {
        self.1.abort();
    }
}

fn refuse(code: &str) -> (u16, Value) {
    let status = match code { "signed-out" => 401, "forbidden" => 403, "not-found" => 404, "conflict" => 412, "name-taken" => 409, "bad-name" => 422, "too-large" => 413, "too-many" => 429, "unavailable" => 503, _ => 400 };
    (status, json!({ "error": { "code": code, "message": format!("Refused: {code}.") } }))
}

fn describe(f: &CloudFile) -> Value {
    json!({ "id": f.id, "workspace": f.workspace, "parent": f.parent, "name": f.name, "kind": f.kind, "size": f.size, "version": f.version, "seq": f.seq, "updated": 5, "updatedBy": null, "deleted": f.deleted })
}

impl Cloud {
    fn taken(&self, ws: &str, parent: Option<&str>, name: &str, but: Option<&str>) -> bool {
        self.files.values().any(|(f, _)| !f.deleted && f.workspace == ws && f.parent.as_deref() == parent && f.name.to_lowercase() == name.to_lowercase() && Some(f.id.as_str()) != but)
    }

    fn folder(&self, ws: &str, id: Option<&str>) -> bool {
        id.is_none_or(|id| self.files.get(id).is_some_and(|(f, _)| f.folder() && !f.deleted && f.workspace == ws))
    }

    fn raise(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    fn create(&mut self, ws: &str, parent: Option<&str>, name: &str, data: Option<&[u8]>) -> Result<CloudFile, &'static str> {
        if name.starts_with(['.', ' ']) || name.contains(['/', '?', '*']) { return Err("bad-name") }
        if !self.folder(ws, parent) { return Err("not-found") }
        if self.taken(ws, parent, name, None) { return Err("name-taken") }
        self.next += 1;
        let kind = if data.is_none() { "folder" } else { files::kind_of(Path::new(name)).unwrap_or("other") };
        let file = CloudFile { id: format!("f{}", self.next), workspace: ws.into(), parent: parent.map(Into::into), name: name.into(), kind: kind.into(), size: data.map_or(0, |d| d.len() as u64), version: data.map(sha), seq: self.raise(), deleted: false };
        let data = data.unwrap_or_default().to_vec();
        self.history.insert(String::from_utf8_lossy(&data).into_owned());
        self.files.insert(file.id.clone(), (file.clone(), data));
        Ok(file)
    }

    fn write(&mut self, id: &str, data: &[u8]) -> CloudFile {
        let mut data = data.to_vec();
        if let Some((_, end)) = self.room.as_ref().filter(|(open, end)| open == id && !data.ends_with(end.as_bytes())) {
            data.extend(end.as_bytes());
        }
        let seq = self.raise();
        self.history.insert(String::from_utf8_lossy(&data).into_owned());
        let (file, old) = self.files.get_mut(id).unwrap();
        (file.version, file.size, file.seq) = (Some(sha(&data)), data.len() as u64, seq);
        *old = data;
        file.clone()
    }

    fn change(&mut self, id: &str, name: Option<&str>, parent: Option<Option<&str>>) -> Result<CloudFile, &'static str> {
        let old = self.files.get(id).filter(|(f, _)| !f.deleted).ok_or("not-found")?.0.clone();
        let (name, parent) = (name.unwrap_or(&old.name).to_owned(), parent.map_or(old.parent.clone(), |p| p.map(Into::into)));
        if old.kind != "folder" && old.kind != "other" && files::kind_of(Path::new(&name)) != Some(&old.kind) { return Err("bad-name") }
        if !self.folder(&old.workspace, parent.as_deref()) { return Err("not-found") }
        let mut up = parent.clone();
        while let Some(p) = up {
            if p == id { return Err("bad-request") }
            up = self.files[&p].0.parent.clone();
        }
        if self.taken(&old.workspace, parent.as_deref(), &name, Some(id)) { return Err("name-taken") }
        let seq = self.raise();
        let file = &mut self.files.get_mut(id).unwrap().0;
        (file.name, file.parent, file.seq) = (name, parent, seq);
        Ok(file.clone())
    }

    fn delete(&mut self, id: &str) {
        let seq = self.raise();
        let mut todo = vec![id.to_owned()];
        while let Some(id) = todo.pop() {
            todo.extend(self.files.values().filter(|(f, _)| !f.deleted && f.parent.as_deref() == Some(&id)).map(|(f, _)| f.id.clone()));
            let file = &mut self.files.get_mut(&id).unwrap().0;
            (file.deleted, file.seq) = (true, seq);
        }
    }

    fn path(&self, id: &str) -> String {
        let file = &self.files[id].0;
        file.parent.as_ref().map_or(file.name.clone(), |p| format!("{}/{}", self.path(p), file.name))
    }

    fn id(&self, path: &str) -> String {
        self.files.values().find(|(f, _)| !f.deleted && self.path(&f.id) == path).unwrap_or_else(|| panic!("no {path} in the cloud")).0.id.clone()
    }

    /// Folders are shown with a slash.
    fn tree(&self, ws: &str) -> Tree {
        self.files.values().filter(|(f, _)| !f.deleted && f.workspace == ws).map(|(f, d)| if f.folder() { (self.path(&f.id) + "/", String::new()) } else { (self.path(&f.id), String::from_utf8_lossy(d).into_owned()) }).collect()
    }

    fn answer(&mut self, method: &Method, path: &str, query: &HashMap<String, String>, bearer: Option<&str>, tag: Option<&str>, body: &[u8]) -> (u16, Value, Option<Vec<u8>>) {
        let ok = |v: Value| (200, v, None);
        let no = |code: &str| { let (status, body) = refuse(code); (status, body, None) };
        let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
        let json: Value = serde_json::from_slice(body).unwrap_or_default();
        if parts[1] == "auth" {
            return match parts[2..] {
                ["device", "code"] => {
                    assert_eq!(json, json!({ "client_id": "openpleat-desktop" }));
                    let link = self.link.clone().unwrap_or(format!("{}/device", self.url));
                    ok(json!({ "device_code": "dev", "user_code": "ABCD2345", "verification_uri": link, "verification_uri_complete": format!("{link}?user_code=ABCD2345"), "expires_in": 60, "interval": 1 }))
                }
                ["device", "token"] => {
                    assert_eq!(json, json!({ "grant_type": "urn:ietf:params:oauth:grant-type:device_code", "device_code": "dev", "client_id": "openpleat-desktop" }));
                    self.polled.push(Instant::now());
                    let next = self.device.pop_front().unwrap_or(json!("authorization_pending"));
                    match next.as_str() {
                        Some(error) => (400, json!({ "error": error, "error_description": "…" }), None),
                        None => ok(next),
                    }
                }
                ["sign-out"] => {
                    let known = bearer.is_some_and(|t| self.tokens.remove(t).is_some());
                    ok(json!({ "success": known }))
                }
                ["organization", what] => {
                    let failed = |status: u16, code: &str| (status, json!({ "code": code, "message": "In the words of the library." }), None);
                    let Some(user) = bearer.and_then(|t| self.tokens.get(t)).cloned() else { return no("signed-out") };
                    match what {
                        "create" => {
                            let (name, slug) = (json["name"].as_str().unwrap(), json["slug"].as_str().unwrap());
                            if name.contains(['/', '\\']) { return failed(400, "BAD_NAME") }
                            if self.roles.keys().filter(|(u, _)| *u == user).count() >= 5 { return failed(403, "YOU_HAVE_REACHED_THE_MAXIMUM_NUMBER_OF_ORGANIZATIONS") }
                            if self.slugs.iter().any(|(_, s)| s == slug) { return failed(400, "ORGANIZATION_ALREADY_EXISTS") }
                            let id = format!("made{}", self.slugs.len() + 1);
                            self.slugs.push((id.clone(), slug.into()));
                            self.names.insert(id.clone(), name.into());
                            self.roles.insert((user, id.clone()), "owner".into());
                            ok(json!({ "id": id, "name": name, "slug": slug, "logo": null, "members": [] }))
                        }
                        "list" => ok(self.roles.keys().filter(|(u, _)| *u == user).map(|(_, w)| json!({ "id": w, "name": self.names.get(w), "slug": self.slugs.iter().find(|(id, _)| id == w).map_or(w, |(_, s)| s) })).collect()),
                        "update" => {
                            let id = json["organizationId"].as_str().unwrap().to_owned();
                            if self.roles.get(&(user, id.clone())).is_none_or(|r| r != "owner") { return failed(403, "YOU_ARE_NOT_ALLOWED_TO_UPDATE_THIS_ORGANIZATION") }
                            self.names.insert(id.clone(), json["data"]["name"].as_str().unwrap().into());
                            ok(json!({ "id": id }))
                        }
                        _ => no("not-found"),
                    }
                }
                _ => no("not-found"),
            };
        }
        let Some(user) = bearer.and_then(|t| self.tokens.get(t)).cloned() else { return no("signed-out") };
        if parts[2..] == ["me"] {
            let mut all: Vec<Value> = self.roles.iter().filter(|((u, _), _)| *u == user).map(|((_, w), role)| json!({ "id": w, "name": self.names.get(w).unwrap_or(w), "role": role })).collect();
            all.sort_by_key(|w| w["id"].to_string());
            return ok(json!({ "user": { "id": user, "name": user, "email": format!("{user}@example.com"), "image": null }, "workspaces": all }));
        }
        let ws = parts[3];
        let Some(role) = self.roles.get(&(user, ws.to_owned())).cloned() else { return no("not-found") };
        if *method != Method::GET {
            if role == "viewer" { return no("forbidden") }
            self.writes.push(format!("{method} {path}"));
        }
        let done = |r: Result<CloudFile, &'static str>| r.map_or_else(no, |f| ok(describe(&f)));
        let there = parts.get(5).and_then(|id| self.files.get(*id)).filter(|(f, _)| !f.deleted && f.workspace == ws).cloned();
        match (method, &parts[4..]) {
            (&Method::GET, ["changes"]) => {
                let since: u64 = query["since"].parse().unwrap();
                let mut all: Vec<&CloudFile> = self.files.values().map(|(f, _)| f).filter(|f| f.workspace == ws && f.seq > since && (since > 0 || !f.deleted)).collect();
                all.sort_by_key(|f| f.seq);
                // Small pages, which never end within one seq.
                let end = all.get(4).map_or(u64::MAX, |f| f.seq);
                let more = all.last().is_some_and(|f| f.seq > end);
                all.retain(|f| f.seq <= end);
                ok(json!({ "files": all.iter().map(|f| describe(f)).collect::<Vec<_>>(), "seq": if more { end } else { self.seq.max(since) }, "more": more }))
            }
            (&Method::POST, ["files"]) => {
                let r = self.create(ws, query.get("parent").map(String::as_str), &query["name"], (query.get("folder").map(String::as_str) != Some("1")).then_some(body));
                done(r)
            }
            (&Method::GET, ["files", _, "content"]) => {
                self.meanwhile.take().into_iter().for_each(|f| f());
                there.map_or_else(|| no("not-found"), |(f, d)| (200, json!(f.version), Some(d)))
            }
            (&Method::PUT, ["files", id, "content"]) => match there {
                None => no("not-found"),
                Some((f, _)) if f.version.as_ref().map(|v| format!("\"{v}\"")).as_deref() != tag => {
                    let (status, mut body) = refuse("conflict");
                    body["file"] = describe(&f);
                    (status, body, None)
                }
                Some(_) => { let f = self.write(id, body); ok(describe(&f)) }
            },
            (&Method::PATCH, ["files", id]) => {
                let r = self.change(id, json["name"].as_str(), json.get("parent").map(|p| p.as_str()));
                done(r)
            }
            (&Method::DELETE, ["files", id]) => match there {
                None => no("not-found"),
                Some((f, _)) => {
                    let now = self.late.take().map_or(f.version.clone(), |text| self.write(id, text.as_bytes()).version);
                    if tag.is_some() && now.as_ref().map(|v| format!("\"{v}\"")).as_deref() != tag {
                        let (status, mut body) = refuse("conflict");
                        body["file"] = describe(&self.files[*id].0);
                        return (status, body, None);
                    }
                    self.delete(id);
                    ok(describe(&f))
                }
            },
            _ => no("not-found"),
        }
    }
}

async fn answer(cloud: Arc<Mutex<Cloud>>, request: Request<Incoming>) -> Result<Response<Full<Bytes>>, String> {
    let (head, body) = request.into_parts();
    let body = body.collect().await.map_err(|e| e.to_string())?.to_bytes();
    let path = percent_encoding::percent_decode_str(head.uri.path()).decode_utf8_lossy().into_owned();
    let query: HashMap<String, String> = url::form_urlencoded::parse(head.uri.query().unwrap_or_default().as_bytes()).into_owned().collect();
    let header = |k: &str| head.headers.get(k).and_then(|v| v.to_str().ok());
    let mut cloud = cloud.lock().unwrap();
    cloud.asked += 1;
    if cloud.offline {
        return Err("offline".into());
    }
    let line = format!("{} {path}", head.method);
    let fault = cloud.faults.iter().position(|(part, _)| line.contains(part)).map(|i| cloud.faults.remove(i).1);
    if let Some(Some(code)) = fault {
        let (status, body) = refuse(code);
        return Ok(Response::builder().status(status).body(Full::from(body.to_string())).unwrap());
    }
    let (status, value, data) = cloud.answer(&head.method, &path, &query, header("authorization").and_then(|v| v.strip_prefix("Bearer ")), header("if-match"), &body);
    if fault.is_some() {
        return Err("the answer got lost".into());
    }
    let reply = Response::builder().status(status);
    Ok(match data {
        Some(data) => reply.header("etag", format!("W/\"{}\"", value.as_str().unwrap())).body(Full::from(data)),
        None => reply.header("content-type", "application/json").body(Full::from(value.to_string())),
    }.unwrap())
}

impl Server {
    async fn start() -> Server {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut cloud = Cloud { url: format!("http://{}", listener.local_addr().unwrap()), ..Cloud::default() };
        for (user, role) in [("maya", "owner"), ("ben", "member"), ("vic", "viewer")] {
            cloud.roles.insert((user.into(), WS.into()), role.into());
            cloud.tokens.insert(format!("{user}-token"), user.into());
        }
        cloud.names.insert(WS.into(), "Team".into());
        let cloud = Arc::new(Mutex::new(cloud));
        let shared = cloud.clone();
        let task = tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let cloud = shared.clone();
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |r| answer(cloud.clone(), r));
                    let _ = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
                });
            }
        });
        Server(cloud, task)
    }

    fn with<T>(&self, f: impl FnOnce(&mut Cloud) -> T) -> T {
        f(&mut self.0.lock().unwrap())
    }
    fn url(&self) -> Url {
        Url::parse(&self.with(|c| c.url.clone())).unwrap()
    }
    fn tree(&self) -> Tree {
        self.with(|c| c.tree(WS))
    }
    /// Somebody else works in the browser.
    fn put(&self, path: &str, data: &str) {
        self.with(|c| {
            let (parent, name) = path.rsplit_once('/').map_or((None, path), |(p, n)| (Some(c.id(p)), n));
            match c.tree(WS).contains_key(path) {
                true => { let id = c.id(path); c.write(&id, data.as_bytes()); }
                false => { c.create(WS, parent.as_deref(), name, Some(data.as_bytes())).unwrap(); }
            }
        })
    }
    fn mkdir(&self, path: &str) {
        self.with(|c| { let (parent, name) = path.rsplit_once('/').map_or((None, path), |(p, n)| (Some(c.id(p)), n)); c.create(WS, parent.as_deref(), name, None).unwrap(); })
    }
    fn mv(&self, from: &str, to: &str) {
        self.with(|c| { let (parent, name) = to.rsplit_once('/').map_or((None, to), |(p, n)| (Some(c.id(p)), n)); let id = c.id(from); c.change(&id, Some(name), Some(parent.as_deref())).unwrap(); })
    }
    fn rm(&self, path: &str) {
        self.with(|c| { let id = c.id(path); c.delete(&id) })
    }
    fn id(&self, path: &str) -> String {
        self.with(|c| c.id(path))
    }
    fn writes(&self) -> Vec<String> {
        self.with(|c| std::mem::take(&mut c.writes))
    }
    fn fault(&self, part: &str, code: Option<&'static str>) {
        self.with(|c| c.faults.push((part.into(), code)));
    }
}

// ---- A computer with a synced folder

struct Computer {
    dir: tempfile::TempDir,
    folder: Folder,
    cloud: Client,
    person: String,
    role: &'static str,
}

impl Computer {
    fn new(server: &Server, person: &str) -> Computer {
        let dir = tempfile::Builder::new().prefix("sync").tempdir().unwrap();
        fs::create_dir_all(dir.path().join("library")).unwrap();
        fs::create_dir_all(dir.path().join("trash")).unwrap();
        let mark = format!("mark-{person}");
        let path = crate::spaces::make(&files::resolve(&dir.path().join("library")), "Team", &mark).unwrap();
        let mut folder = Folder::begin(&path, &mark, "down");
        (folder.fresh, folder.first) = (false, None);
        Computer { dir, folder, cloud: Client::new(&server.url(), &format!("{person}-token")).unwrap(), person: person.into(), role: if person == "vic" { "viewer" } else { "member" } }
    }

    fn library(&self) -> PathBuf {
        files::resolve(&self.dir.path().join("library"))
    }
    fn at(&self, path: &str) -> PathBuf {
        self.library().join("Team").join(path)
    }

    async fn run(&mut self, fetch: bool, look: bool, quiet: Duration) -> Result<Outcome, Stop> {
        let (library, trash) = (self.library(), self.dir.path().join("trash"));
        let to_trash = move |p: &Path| {
            let n = fs::read_dir(&trash).unwrap().count();
            fs::rename(p, trash.join(format!("{n} {}", files::file_name(p)))).map_err(|e| e.to_string())
        };
        let workspace = Workspace { id: WS.into(), name: "Team".into(), role: self.role.into() };
        let job = Job { cloud: &self.cloud, workspace: &workspace, library: &library, person: &self.person, trash: &to_trash, busy: &|| (), moved: &|_| (), quiet, fetch, look };
        engine::run(&job, &mut self.folder).await
    }
    async fn try_sync(&mut self) -> Result<Outcome, Stop> {
        self.run(true, true, Duration::ZERO).await
    }
    async fn sync(&mut self) -> Vec<String> {
        let out = self.try_sync().await.unwrap();
        assert_eq!(out.wait, None);
        out.notes
    }
    /// As after a start of the app: only what was stored is known.
    fn restart(&mut self) {
        let file = self.dir.path().join("state.json");
        self.folder.save(&file).unwrap();
        self.folder = Folder::load(&file, &self.folder.mark);
    }

    fn put(&self, path: &str, data: &str) {
        fs::create_dir_all(self.at(path).parent().unwrap()).unwrap();
        fs::write(self.at(path), data).unwrap();
    }
    fn mv(&self, from: &str, to: &str) {
        fs::rename(self.at(from), self.at(to)).unwrap();
    }
    fn rm(&self, path: &str) {
        let path = self.at(path);
        if path.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) }.unwrap();
    }
    fn tree(&self) -> Tree {
        list(&self.library().join("Team"))
    }
    fn trash(&self) -> Tree {
        list(&self.dir.path().join("trash"))
    }
    fn conflicts(&self) -> Vec<String> {
        self.folder.conflicts.iter().map(|c| c.path.clone()).collect()
    }
}

fn list(root: &Path) -> Tree {
    let (mut all, mut todo) = (Tree::new(), vec![PathBuf::new()]);
    while let Some(dir) = todo.pop() {
        for e in fs::read_dir(root.join(&dir)).unwrap().flatten() {
            let path = dir.join(e.file_name());
            let shown = path.to_string_lossy().replace('\\', "/");
            if e.file_name().to_string_lossy() == ".openpleat-sync" {
                continue;
            }
            if e.file_type().unwrap().is_dir() {
                all.insert(shown + "/", String::new());
                todo.push(path);
            } else {
                all.insert(shown, fs::read_to_string(e.path()).unwrap_or_default());
            }
        }
    }
    all
}

/// Both sides are the same, and another run has nothing to do.
async fn same(server: &Server, computers: &mut [&mut Computer]) -> Tree {
    server.writes();
    for c in computers.iter_mut() {
        assert_eq!(c.sync().await, Vec::<String>::new());
        assert_eq!(c.tree(), server.tree());
    }
    assert_eq!(server.writes(), Vec::<String>::new());
    server.tree()
}

#[tokio::test]
async fn first_download_and_first_upload() {
    let server = Server::start().await;
    server.mkdir("docs");
    server.mkdir("docs/deep");
    for i in 0..12 {
        server.put(&format!("docs/deep/{i}.md"), &format!("text {i}"));
    }
    server.put("Plan.board", "{}");
    server.put("empty.md", "");
    let (mut a, mut b) = (Computer::new(&server, "maya"), Computer::new(&server, "ben"));
    a.put("mine/own.md", "own");
    a.put("photo.png", "png");
    // The same on both sides already.
    a.put("Plan.board", "{}");
    assert_eq!(a.sync().await, Vec::<String>::new());
    assert_eq!(server.writes().len(), 3, "a folder, its file and the picture");
    b.sync().await;
    let all = same(&server, &mut [&mut a, &mut b]).await;
    assert_eq!((all.len(), all["mine/own.md"].as_str(), all["docs/deep/11.md"].as_str()), (19, "own", "text 11"));
    assert!(a.conflicts().is_empty() && b.conflicts().is_empty());
}

#[tokio::test]
async fn changes_go_both_ways() {
    let server = Server::start().await;
    let (mut a, mut b) = (Computer::new(&server, "maya"), Computer::new(&server, "ben"));
    a.put("one.md", "1");
    a.put("two.md", "2");
    a.put("docs/three.md", "3");
    a.sync().await;
    b.sync().await;
    let ids = ["one.md", "two.md", "docs/three.md"].map(|p| server.id(p));

    a.put("one.md", "1a");
    b.put("two.md", "2b");
    b.put("docs/new.md", "n");
    a.rm("docs/three.md");
    a.sync().await;
    b.sync().await;
    a.sync().await;
    assert_eq!(same(&server, &mut [&mut a, &mut b]).await, tree([("one.md", "1a"), ("two.md", "2b"), ("docs/", ""), ("docs/new.md", "n")]));
    assert_eq!([&ids[0], &ids[1]], [&server.id("one.md"), &server.id("two.md")]);
    // What somebody else deleted can be taken out of the trash.
    assert_eq!(b.trash(), tree([("0 three.md", "3")]));
}

#[tokio::test]
async fn renames_and_moves_keep_the_file() {
    let server = Server::start().await;
    let (mut a, mut b) = (Computer::new(&server, "maya"), Computer::new(&server, "ben"));
    for (p, t) in [("one.md", "1"), ("two.md", "2"), ("docs/x.md", "x"), ("docs/deep/y.md", "y"), ("other/z.md", "z")] {
        a.put(p, t);
    }
    a.sync().await;
    b.sync().await;
    let ids = ["one.md", "two.md", "docs", "docs/deep", "docs/x.md", "docs/deep/y.md"].map(|p| server.id(p));
    server.writes();

    // Here: a new name, a move with an edit, a folder with everything in it, and only another case.
    a.mv("one.md", "uno.md");
    a.mv("two.md", "other/two.md");
    a.put("other/two.md", "2 edited");
    a.mv("docs", "other/papers");
    a.mv("other/z.md", "other/Z.md");
    a.sync().await;
    assert!(server.writes().iter().all(|w| w.starts_with("PATCH") || w.starts_with("PUT")));
    b.sync().await;
    let now = ["uno.md", "other/two.md", "other/papers", "other/papers/deep", "other/papers/x.md", "other/papers/deep/y.md"].map(|p| server.id(p));
    assert_eq!(ids, now);
    same(&server, &mut [&mut a, &mut b]).await;
    assert!(b.trash().is_empty());

    // There, on top of a rename and an edit here.
    server.mv("other/papers", "papers");
    server.mv("uno.md", "papers/eins.md");
    server.mv("other/Z.md", "other/z.md");
    b.put("other/papers/x.md", "x edited");
    b.mv("uno.md", "one again.md");
    b.sync().await;
    a.sync().await;
    let all = same(&server, &mut [&mut a, &mut b]).await;
    assert_eq!(all, tree([("other/", ""), ("other/two.md", "2 edited"), ("other/z.md", "z"), ("papers/", ""), ("papers/deep/", ""), ("papers/deep/y.md", "y"), ("papers/x.md", "x edited"), ("papers/eins.md", "1")]));
    assert_eq!(ids[0], server.id("papers/eins.md"));
}

#[tokio::test]
async fn names_can_be_swapped_and_folders_turned_inside_out() {
    let server = Server::start().await;
    let (mut a, mut b) = (Computer::new(&server, "maya"), Computer::new(&server, "ben"));
    for (p, t) in [("a.md", "a"), ("b.md", "b"), ("one/1.md", "1"), ("two/2.md", "2")] {
        a.put(p, t);
    }
    a.sync().await;
    b.sync().await;
    server.mv("a.md", "tmp.md");
    server.mv("b.md", "a.md");
    server.mv("tmp.md", "b.md");
    server.mv("one", "two/one");
    b.mv("two", "one/two");
    b.sync().await;
    b.sync().await;
    a.sync().await;
    assert_eq!(same(&server, &mut [&mut a, &mut b]).await, tree([("a.md", "b"), ("b.md", "a"), ("two/", ""), ("two/2.md", "2"), ("two/one/", ""), ("two/one/1.md", "1")]));
    assert!(b.conflicts().is_empty() && b.trash().is_empty());
}

#[tokio::test]
async fn both_changed_leaves_both() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("docs/note.md", "base");
    a.put("same.md", "base");
    a.sync().await;
    let id = server.id("docs/note.md");
    server.put("docs/note.md", "theirs");
    server.put("same.md", "agreed");
    server.put("docs/new.md", "their new");
    a.put("docs/note.md", "mine");
    a.put("same.md", "agreed");
    a.put("docs/new.md", "my new");
    a.sync().await;
    let all = same(&server, &mut [&mut a]).await;
    assert_eq!((all["docs/note.md"].as_str(), all["docs/new.md"].as_str(), all["same.md"].as_str(), all.len()), ("theirs", "their new", "agreed", 6));
    assert_eq!(server.id("docs/note.md"), id);
    let copies = a.conflicts();
    assert_eq!(copies.len(), 2);
    for (path, text) in copies.iter().map(|c| (c, if c.contains("note") { "mine" } else { "my new" })) {
        assert!(path.starts_with("docs/n") && path.contains(" (conflict, maya 20") && path.ends_with(").md"), "{path}");
        assert_eq!(all[path], text);
    }
}

#[tokio::test]
async fn work_that_goes_on_during_a_download_is_kept() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("note.md", "base");
    a.sync().await;
    server.put("note.md", "theirs");
    server.put("new.md", "their new");
    let (note, new) = (a.at("note.md"), a.at("new.md"));
    server.with(|c| c.meanwhile = Some(Box::new(move || { fs::write(note, "mine").unwrap(); fs::write(new, "my new").unwrap(); })));
    a.sync().await;
    let all = same(&server, &mut [&mut a]).await;
    assert_eq!((all["note.md"].as_str(), all["new.md"].as_str(), all.len()), ("theirs", "their new", 4));
    let copies: HashSet<&str> = a.conflicts().iter().map(|c| all[c].as_str()).collect();
    assert_eq!(copies, HashSet::from(["mine", "my new"]));
}

#[tokio::test]
async fn quick_work_during_a_download_is_kept() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    for i in 0..15 {
        let (base, theirs, mine) = (format!("base {i:02}"), format!("them {i:02}"), format!("mine {i:02}"));
        a.put("note.md", &base);
        a.sync().await;
        server.put("note.md", &theirs);
        // Saved right before sync looks, and once more with the same size while it downloads.
        a.put("note.md", &base);
        let note = a.at("note.md");
        let text = mine.clone();
        server.with(|c| c.meanwhile = Some(Box::new(move || fs::write(note, text).unwrap())));
        a.sync().await;
        let all = same(&server, &mut [&mut a]).await;
        assert!(all.values().any(|v| *v == mine) && all.values().any(|v| *v == theirs), "{i}: {all:?}");
    }
}

#[tokio::test]
async fn an_edit_wins_over_a_deletion() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    for p in ["here.md", "there.md", "both.md", "docs/kept.md", "docs/gone.md", "old/x.md", "old/y.md"] {
        a.put(p, p);
    }
    a.sync().await;
    // Edited in the cloud and deleted here, also with the folder around it.
    server.put("here.md", "edited there");
    a.rm("here.md");
    server.put("old/x.md", "edited there too");
    a.rm("old");
    // Edited here and deleted in the cloud, also with the folder around it.
    a.put("there.md", "edited here");
    server.rm("there.md");
    a.put("docs/kept.md", "edited here too");
    server.rm("docs");
    server.rm("both.md");
    a.rm("both.md");
    // Also by a run that was only meant to send.
    a.run(false, true, Duration::ZERO).await.unwrap();
    assert_eq!(same(&server, &mut [&mut a]).await, tree([("here.md", "edited there"), ("there.md", "edited here"), ("docs/", ""), ("docs/kept.md", "edited here too"), ("old/", ""), ("old/x.md", "edited there too")]));
    assert_eq!(a.trash(), tree([("0 gone.md", "docs/gone.md")]));
    assert!(a.conflicts().is_empty());
}

#[tokio::test]
async fn a_folder_goes_to_the_trash_as_one() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("docs/a.md", "a");
    a.put("docs/deep/b.md", "b");
    a.sync().await;
    fs::write(a.at("docs/.DS_Store"), "x").unwrap();
    server.rm("docs");
    a.sync().await;
    assert_eq!(a.trash(), tree([("0 docs/", ""), ("0 docs/.DS_Store", "x"), ("0 docs/a.md", "a"), ("0 docs/deep/", ""), ("0 docs/deep/b.md", "b")]));
    assert!(same(&server, &mut [&mut a]).await.is_empty());
}

#[tokio::test]
async fn an_edit_at_the_moment_of_a_deletion_comes_back() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("note.md", "1");
    a.sync().await;
    a.rm("note.md");
    server.with(|c| c.late = Some("2"));
    a.sync().await;
    assert_eq!(same(&server, &mut [&mut a]).await, tree([("note.md", "2")]));
}

#[tokio::test]
async fn a_change_within_the_same_tick_is_noticed() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    // Both writes get the same time, as on Linux when they are a few milliseconds apart.
    let time = SystemTime::now() + Duration::from_secs(60);
    for text in ["1", "2", "3"] {
        a.put("note.md", text);
        fs::File::options().write(true).open(a.at("note.md")).unwrap().set_modified(time).unwrap();
        a.sync().await;
        assert_eq!(server.tree()["note.md"], text);
    }
}

/// Most disks of Linux give the number of a deleted file to the next one.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_new_file_is_not_the_deleted_one_renamed() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    for i in 0..20 {
        let (old, new) = (format!("old {i}.md"), format!("new {i}.md"));
        a.put(&old, "secret");
        a.sync().await;
        let id = server.with(|c| c.id(&old));
        tokio::time::sleep(Duration::from_millis(12)).await;
        a.rm(&old);
        a.put(&new, "something else");
        a.sync().await;
        assert_ne!(server.with(|c| c.id(&new)), id, "a link to the old one would show the new one");
        a.rm(&new);
        a.sync().await;
    }
}

#[tokio::test]
async fn a_lost_answer_does_nothing_twice() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("note.md", "1");
    a.put("docs/x.md", "x");
    for lost in ["POST", "POST", "POST"] {
        server.fault(lost, None);
        assert!(matches!(a.try_sync().await, Err(Stop::Cloud(Failure::Offline))));
    }
    // The file that arrived unnoticed goes on being edited.
    a.put("note.md", "2");
    a.sync().await;
    assert_eq!(same(&server, &mut [&mut a]).await, tree([("note.md", "2"), ("docs/", ""), ("docs/x.md", "x")]));

    server.fault("PUT", None);
    a.put("note.md", "3");
    assert!(a.try_sync().await.is_err());
    a.put("note.md", "4");
    a.restart();
    // Even a run that would only have sent something asks first.
    a.run(false, true, Duration::ZERO).await.unwrap();
    assert_eq!(server.tree()["note.md"], "4");
    for (lost, change) in [("PATCH", "rename"), ("DELETE", "delete")] {
        server.fault(lost, None);
        if change == "rename" { a.mv("note.md", "other.md") } else { a.rm("docs") }
        assert!(a.try_sync().await.is_err());
        a.sync().await;
    }
    assert_eq!(same(&server, &mut [&mut a]).await, tree([("other.md", "4")]));
    assert!(a.conflicts().is_empty() && a.trash().is_empty());
}

#[tokio::test]
async fn works_offline_and_catches_up() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("a.md", "a");
    a.sync().await;
    server.with(|c| c.offline = true);
    a.put("b.md", "b");
    a.mv("a.md", "c.md");
    assert!(matches!(a.try_sync().await, Err(Stop::Cloud(Failure::Offline))));
    a.restart();
    server.with(|c| c.offline = false);
    server.put("d.md", "d");
    a.sync().await;
    assert_eq!(same(&server, &mut [&mut a]).await, tree([("b.md", "b"), ("c.md", "a"), ("d.md", "d")]));
}

#[tokio::test]
async fn an_interrupted_run_goes_on() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    for i in 0..6 {
        server.put(&format!("there {i}.md"), &format!("t{i}"));
        a.put(&format!("here {i}.md"), &format!("h{i}"));
    }
    // Ended at every request in turn, by the network or by dropping the run, and started from what was stored.
    for i in 0..40 {
        if i % 2 == 0 {
            server.fault("", if i % 4 == 0 { None } else { Some("unavailable") });
            let _ = a.try_sync().await;
        } else {
            let _ = tokio::time::timeout(Duration::from_millis(i / 4), a.try_sync()).await;
        }
        a.restart();
    }
    server.with(|c| c.faults.clear());
    a.sync().await;
    assert_eq!(same(&server, &mut [&mut a]).await.len(), 12);
    assert!(a.conflicts().is_empty() && a.trash().is_empty());
}

#[tokio::test]
async fn many_missing_files_are_no_wish_to_delete() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    for i in 0..20 {
        a.put(&format!("docs/{i}.md"), &format!("{i}"));
    }
    a.sync().await;
    server.writes();
    a.rm("docs");
    server.put("new.md", "n");
    let Err(Stop::Here(why)) = a.try_sync().await else { panic!("it has to stop") };
    assert!(why.contains("20 of 20 files are gone"), "{why}");
    assert!(server.writes().is_empty() && !a.at("new.md").exists());
    // Switching it off and on brings them back.
    a.folder.fresh = true;
    a.restart();
    a.sync().await;
    assert_eq!(same(&server, &mut [&mut a]).await.len(), 22);
    // A few are a wish.
    for i in 0..9 {
        a.rm(&format!("docs/{i}.md"));
    }
    a.sync().await;
    assert_eq!(same(&server, &mut [&mut a]).await.len(), 13);
}

#[tokio::test]
async fn a_missing_folder_stops_the_sync_and_a_renamed_one_is_found() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("a.md", "a");
    a.sync().await;
    let (library, elsewhere) = (a.library(), a.dir.path().join("elsewhere"));
    // Its new place is found by the hidden file, whatever its name.
    fs::create_dir(library.join("Work")).unwrap();
    fs::rename(library.join("Team"), library.join("Work/Our team")).unwrap();
    fs::write(library.join("Work/Our team/b.md"), "b").unwrap();
    a.sync().await;
    assert_eq!((a.folder.path.as_str(), server.tree()), ("Work/Our team", tree([("a.md", "a"), ("b.md", "b")])));

    fs::rename(library.join("Work/Our team"), &elsewhere).unwrap();
    server.writes();
    let gone = |r: Result<Outcome, Stop>| matches!(r, Err(Stop::Here(why)) if why.contains("“Our team” is not in your library"));
    assert!(gone(a.try_sync().await));
    // An empty folder in its place is not the same folder.
    fs::create_dir(library.join("Work/Our team")).unwrap();
    assert!(gone(a.try_sync().await));
    assert!(server.writes().is_empty() && fs::read_dir(library.join("Work/Our team")).unwrap().next().is_none());
    fs::remove_dir(library.join("Work/Our team")).unwrap();
    fs::rename(&elsewhere, library.join("Team")).unwrap();
    a.sync().await;
    same(&server, &mut [&mut a]).await;
}

#[tokio::test]
async fn hostile_names_stay_outside() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("docs/ok.md", "ok");
    a.sync().await;
    let (docs, ok) = (server.id("docs"), server.id("docs/ok.md"));
    fs::write(a.dir.path().join("library/secret.md"), "secret").unwrap();
    server.with(|c| {
        for name in ["../secret.md", "..", ".", "", "/etc/x.md", "a/../../x.md", "a\\b.md", "C:x.md", ".hidden.md", ".openpleat-sync", "nul.md", "x.md\0", "node_modules"] {
            let id = c.create(WS, None, "plain.md", Some(b"evil")).unwrap().id;
            c.files.get_mut(&id).unwrap().0.name = name.into();
        }
        // A folder in itself, one in a file, and one whose parent does not exist.
        for parent in ["loop", "file", "nowhere"] {
            let id = c.create(WS, None, parent, None).unwrap().id;
            let to = match parent { "loop" => id.clone(), "file" => ok.clone(), _ => "nowhere".into() };
            c.files.get_mut(&id).unwrap().0.parent = Some(to);
        }
        // An old name that turns bad.
        let seq = c.raise();
        let file = &mut c.files.get_mut(&docs).unwrap().0;
        (file.name, file.seq) = ("../../out".into(), seq);
    });
    let out = tokio::time::timeout(Duration::from_secs(20), a.try_sync()).await.expect("no endless loop").unwrap();
    assert_eq!(out.notes.len(), 14, "{:?}", out.notes);
    assert_eq!(a.tree(), tree([("docs/", ""), ("docs/ok.md", "ok")]));
    assert_eq!(list(a.dir.path()).keys().filter(|k| !k.starts_with("library/Team")).cloned().collect::<Vec<_>>(), ["library/", "library/secret.md", "trash/"]);
    // Asked again, it does not download or complain anew.
    assert_eq!(a.try_sync().await.unwrap().notes.len(), 14);
}

#[cfg(unix)]
#[tokio::test]
async fn links_are_left_alone() {
    use std::os::unix::fs::symlink;
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("docs/x.md", "x");
    a.put("y.md", "y");
    a.sync().await;
    let outside = a.dir.path().join("outside");
    fs::rename(a.at("docs"), &outside).unwrap();
    symlink(&outside, a.at("docs")).unwrap();
    symlink(a.at("y.md"), a.at("link.md")).unwrap();
    server.put("docs/x.md", "changed");
    server.put("docs/new.md", "new");
    server.put("link.md", "mine");
    server.writes();
    let out = a.try_sync().await.unwrap();
    assert!(out.notes.iter().any(|n| n.contains("“x.md” is not updated")), "{:?}", out.notes);
    // Neither followed nor taken for a deletion.
    assert_eq!(list(&outside), tree([("x.md", "x")]));
    assert!(server.writes().is_empty() && a.at("link.md").is_symlink());
    assert_eq!(server.tree().len(), 5);
}

#[tokio::test]
async fn a_viewer_only_downloads() {
    let server = Server::start().await;
    server.put("a.md", "a");
    server.put("b.md", "b");
    let mut v = Computer::new(&server, "vic");
    v.sync().await;
    assert_eq!(v.tree(), server.tree());
    v.put("a.md", "scribbled");
    v.put("own.md", "own");
    v.rm("b.md");
    let out = v.try_sync().await.unwrap();
    assert!(out.notes.is_empty() && out.hint.as_ref().unwrap().contains("(3 items)"), "{:?}", out.hint);
    assert_eq!(v.tree(), tree([("a.md", "scribbled"), ("own.md", "own")]));
    // What is new in the cloud still comes, and nothing of the viewer is lost.
    server.put("a.md", "a2");
    server.put("b.md", "b2");
    v.sync().await;
    assert_eq!((v.tree()["a.md"].as_str(), v.tree()["b.md"].as_str(), v.tree().len()), ("a2", "b2", 4));
    assert_eq!(v.tree()[&v.conflicts()[0]], "scribbled");
    assert!(server.writes().is_empty());
}

#[tokio::test]
async fn refused_files_are_named_and_not_tried_all_the_time() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("what?.md", "?");
    a.put("fine.md", "fine");
    fs::File::create(a.at("big.md")).unwrap().set_len(client::MAX_DOCUMENT + 1).unwrap();
    server.fault("POST", Some("bad-request"));
    for round in 0..2 {
        let notes = a.sync().await;
        assert_eq!(notes.len(), 3, "{notes:?}");
        assert!(notes.iter().any(|n| n.contains("“big.md” is too large")));
        assert_eq!(server.writes().len(), if round == 0 { 1 } else { 0 });
    }
    // Asked by the person, or changed, it is tried again.
    a.folder.retry();
    a.mv("what?.md", "what.md");
    assert_eq!(a.sync().await.len(), 1);
    assert_eq!(server.tree(), tree([("fine.md", "fine"), ("what.md", "?")]));
}

#[tokio::test]
async fn a_file_is_sent_when_it_rests() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    let quiet = Duration::from_millis(400);
    a.put("draw.board", "1");
    assert_eq!(a.run(true, true, quiet).await.unwrap().wait, Some(quiet));
    tokio::time::sleep(Duration::from_millis(250)).await;
    a.put("draw.board", "2");
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(a.run(false, true, quiet).await.unwrap().wait.is_some() && server.tree().is_empty());
    tokio::time::sleep(quiet).await;
    assert_eq!(a.run(false, true, quiet).await.unwrap().wait, None);
    assert_eq!(server.tree(), tree([("draw.board", "2")]));
    // Programs that delete a file and write it again do not delete it for the others.
    let id = server.id("draw.board");
    a.rm("draw.board");
    assert!(a.run(true, true, quiet).await.unwrap().wait.is_some());
    a.put("draw.board", "3");
    tokio::time::sleep(quiet).await;
    a.run(true, true, quiet).await.unwrap();
    assert_eq!((server.id("draw.board"), server.tree()), (id, tree([("draw.board", "3")])));
}

#[tokio::test]
async fn takes_what_a_room_made_of_it() {
    let server = Server::start().await;
    let mut a = Computer::new(&server, "maya");
    a.put("open.md", "text");
    a.sync().await;
    server.with(|c| c.room = Some((c.id("open.md"), " and theirs".into())));
    a.put("open.md", "text, longer");
    a.sync().await;
    assert_eq!(same(&server, &mut [&mut a]).await, tree([("open.md", "text, longer and theirs")]));
    assert!(a.conflicts().is_empty());
}

#[tokio::test]
async fn other_endings_and_spellings() {
    let server = Server::start().await;
    let (mut a, mut b) = (Computer::new(&server, "maya"), Computer::new(&server, "ben"));
    // Decomposed, as some programs on macOS write it.
    a.put("cafe\u{301}.md", "c");
    a.put("notes.md", "n");
    a.sync().await;
    b.sync().await;
    assert_eq!(server.tree(), tree([("caf\u{e9}.md", "c"), ("notes.md", "n")]));
    server.writes();
    a.sync().await;
    assert!(server.writes().is_empty());
    // The cloud does not turn a document into something else, so this is a new file.
    a.mv("notes.md", "notes.txt");
    a.sync().await;
    b.sync().await;
    assert_eq!(server.tree(), tree([("caf\u{e9}.md", "c"), ("notes.txt", "n")]));
    // A file that became a folder.
    b.rm("notes.txt");
    b.put("notes.txt/in.md", "i");
    b.sync().await;
    a.sync().await;
    assert_eq!(a.tree()["notes.txt/in.md"], "i");
}

/// Two computers and the browser do whatever they like, with a bad connection. In the end all have the same, and
/// nothing that nobody threw away is gone.
#[tokio::test]
async fn any_order_of_changes_ends_the_same_everywhere() {
    for seed in 0..60u64 {
        let mut random = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let mut pick = move |n: usize| { random ^= random << 13; random ^= random >> 7; random ^= random << 17; (random >> 20) as usize % n };
        let server = Server::start().await;
        let mut computers = [Computer::new(&server, "maya"), Computer::new(&server, "ben")];
        let (mut made, mut dropped, mut log) = (HashSet::new(), HashSet::new(), vec![]);
        for step in 0..40 {
            let who = pick(2);
            let c = &mut computers[who];
            let all = c.tree();
            let paths: Vec<&String> = all.keys().collect();
            let folders: Vec<String> = paths.iter().filter(|p| p.ends_with('/')).map(|p| p.to_string()).chain(["".into()]).collect();
            let into = folders[pick(folders.len())].clone();
            let any = (!paths.is_empty()).then(|| paths[pick(paths.len())].trim_end_matches('/').to_string());
            let mut forget = |path: &str| all.iter().filter(|(k, _)| *k == path || k.starts_with(&format!("{path}/"))).for_each(|(_, v)| { dropped.insert(v.clone()); });
            match (pick(12), any) {
                (0..=2, _) | (_, None) => {
                    let path = format!("{into}{}.md", ["a", "b", "c", "d"][pick(4)]);
                    if c.at(&path).is_dir() { continue }
                    forget(&path);
                    log.push(format!("{step}: {who} writes {path}"));
                    made.insert(format!("text {step}"));
                    c.put(&path, &format!("text {step}"));
                }
                (3, _) => { log.push(format!("{step}: {who} makes {into}f{}", pick(3))); let _ = fs::create_dir(c.at(&format!("{into}f{}", pick(3)))); }
                (4 | 5, Some(path)) => {
                    let to = format!("{into}{}", files::file_name(Path::new(&path)));
                    if !c.at(&to).exists() && fs::rename(c.at(&path), c.at(&to)).is_ok() { log.push(format!("{step}: {who} moves {path} to {to}")); }
                }
                (6, Some(path)) => {
                    log.push(format!("{step}: {who} deletes {path}"));
                    forget(&path);
                    c.rm(&path);
                }
                (7, _) => server.with(|s| {
                    let there: Vec<String> = s.tree(WS).into_keys().filter(|p| !p.ends_with('/')).collect();
                    if there.is_empty() { return }
                    let path = &there[pick(there.len())];
                    let id = s.id(path);
                    if pick(3) == 0 { s.delete(&id); log.push(format!("{step}: the cloud deletes {path}")); } else { s.write(&id, format!("text {step}").as_bytes()); log.push(format!("{step}: the cloud writes {path}")); }
                }),
                (8, _) => {
                    server.fault(["POST", "PUT", "PATCH", "DELETE", "GET"][pick(5)], if pick(2) == 0 { None } else { Some("unavailable") });
                    log.push(format!("{step}: {who} syncs badly: {:?}", c.try_sync().await.map(|o| o.notes)));
                    server.with(|s| s.faults.clear());
                    c.restart();
                }
                _ => log.push(format!("{step}: {who} syncs: {:?}", c.try_sync().await.map(|o| o.notes))),
            }
        }
        for c in [0, 1, 0, 1, 0] {
            computers[c].try_sync().await.unwrap_or_else(|e| panic!("seed {seed}: {e:?}\n{}", log.join("\n")));
        }
        let story = || format!("seed {seed}\n{}", log.join("\n"));
        server.writes();
        for c in &mut computers {
            assert_eq!(c.sync().await, Vec::<String>::new(), "{}", story());
            assert_eq!(c.tree(), server.tree(), "{}", story());
        }
        assert_eq!(server.writes(), Vec::<String>::new(), "{}", story());
        let kept: HashSet<String> = computers.iter().flat_map(|c| c.trash().into_values()).chain(server.with(|s| s.history.clone())).collect();
        let lost: Vec<_> = made.difference(&dropped).filter(|t| !kept.contains(*t)).collect();
        assert!(lost.is_empty(), "lost {lost:?} {}", story());
    }
}

// ---- The account and the runs around it

struct Desk {
    dir: tempfile::TempDir,
    core: Arc<Core>,
    opened: Arc<Mutex<Vec<String>>>,
    told: Arc<Mutex<Vec<Status>>>,
    lists: Arc<Mutex<Vec<Vec<Space>>>>,
    moved: Arc<Mutex<Vec<(PathBuf, Option<PathBuf>)>>>,
}

fn desk(server: &Server, dir: tempfile::TempDir) -> Desk {
    let (opened, told) = (Arc::new(Mutex::new(vec![])), Arc::new(Mutex::new(vec![])));
    let (lists, moved) = (Arc::new(Mutex::new(vec![])), Arc::new(Mutex::new(vec![])));
    let (l, m) = (lists.clone(), moved.clone());
    let home = files::resolve(dir.path()).join("home");
    let (o, t, library, data, trash) = (opened.clone(), told.clone(), dir.path().join("library"), dir.path().join("data"), dir.path().join("trash"));
    fs::create_dir_all(&library).unwrap();
    fs::create_dir_all(&trash).unwrap();
    let library = files::resolve(&library);
    let host = Host {
        data: data.clone(),
        library: Box::new(move || if library.is_dir() { Ok(library.clone()) } else { Err("The library can’t be found.".into()) }),
        trash: Box::new(move |p| fs::rename(p, trash.join(files::file_name(p))).map_err(|e| e.to_string())),
        show: Box::new(move |s| t.lock().unwrap().push(s.clone())),
        touched: Box::new(|_| ()),
        browse: Box::new(move |l| o.lock().unwrap().push(l.into())),
        visible: Box::new(|| true),
        spaces: Box::new(move |all| l.lock().unwrap().push(all.to_vec())),
        moved: Box::new(move |from, to| m.lock().unwrap().push((from.into(), to.map(Into::into)))),
        known: Known::default(),
        outside: Outside::default(),
        home: Some(home),
    };
    let mut core = Arc::into_inner(Core::new(host, Ok(server.url()), Place::File(data.join("session")))).unwrap();
    (core.quiet, core.second) = (Duration::from_millis(50), Duration::from_millis(20));
    let core = Arc::new(core);
    tokio::spawn(core.clone().live());
    Desk { dir, core, opened, told, lists, moved }
}

impl Desk {
    fn new(server: &Server) -> Desk {
        desk(server, tempfile::tempdir().unwrap())
    }
    async fn until(&self, what: &str, check: impl Fn(&Status) -> bool) -> Status {
        for _ in 0..500 {
            let status = self.core.status();
            if check(&status) {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("waited for {what}, found {:?}", self.core.status());
    }
    async fn sign_in(&self, server: &Server, person: &str) -> Status {
        server.with(|c| {
            c.tokens.insert(format!("{person}-token"), person.into());
            c.device = [json!("authorization_pending"), json!({ "access_token": format!("{person}-token"), "token_type": "Bearer", "expires_in": 5, "scope": "" })].into();
        });
        assert_eq!(self.core.sign_in().await.unwrap().state, "signing-in");
        self.until("the sign-in", |s| s.user.as_ref().is_some_and(|u| u.id == person)).await
    }
    fn library(&self) -> Tree {
        list(&self.dir.path().join("library"))
    }
    fn at(&self, path: &str) -> PathBuf {
        files::resolve(&self.dir.path().join("library")).join(path)
    }
    fn put(&self, path: &str, text: &str) {
        fs::create_dir_all(self.at(path).parent().unwrap()).unwrap();
        fs::write(self.at(path), text).unwrap();
    }
    /// The app ends here and now, and another one starts with what was stored. `change` is what is different by then.
    async fn restart(self, server: &Server, change: impl FnOnce(&Path)) -> Desk {
        let Desk { dir, core, .. } = self;
        let _over = core.take().await;
        // A run that is under way may not write any more, so the next one works on a copy.
        let copy = tempfile::tempdir().unwrap();
        for part in ["library", "data", "trash"] {
            fs::rename(dir.path().join(part), copy.path().join(part)).unwrap();
        }
        change(copy.path());
        std::mem::forget(_over);
        desk(server, copy)
    }
    /// The same, with everything in its place, for paths that are stored in full.
    async fn restart_here(self, server: &Server) -> Desk {
        self.restart_at(server, || (), |_| ()).await
    }
    async fn restart_at(self, server: &Server, change: impl FnOnce(), book: impl FnOnce(&mut Value)) -> Desk {
        let Desk { dir, core, .. } = self;
        // Nothing of the old one goes on, because it never gets the store again.
        std::mem::forget(core.take().await);
        change();
        edit(dir.path(), "workspaces.json", book);
        desk(server, dir)
    }
    async fn list(&self) -> Vec<Space> {
        self.core.list().await
    }
    /// The list in short.
    async fn shown(&self) -> Vec<String> {
        self.list().await.iter().map(|s| {
            let marks = [(s.kind == "local" && s.id != "mine", "local"), (s.away, "away"), (s.out, "out"), (s.gone, "gone")];
            let words: Vec<_> = marks.iter().filter(|(on, _)| *on).map(|(_, w)| *w).collect();
            if words.is_empty() { s.name.clone() } else { format!("{} ({})", s.name, words.join(", ")) }
        }).collect()
    }
    async fn row(&self, name: &str) -> Space {
        self.list().await.into_iter().find(|s| s.name == name && !s.away).unwrap_or_else(|| panic!("no {name} on the list"))
    }
    async fn rest(&self) {
        self.until("the sync to rest", |s| s.state == "idle" && s.last_synced.is_some()).await;
    }
    /// A whole run that began just now.
    async fn one_run(&self, server: &Server) {
        self.rest_or_idle().await;
        let before = server.with(|c| c.asked);
        self.asking("a run", |s| server.with(|c| c.asked) > before && s.state == "idle").await;
    }
    /// Asks for a run until it has taken notice of what changed.
    async fn asking(&self, what: &str, check: impl Fn(&Status) -> bool) {
        for _ in 0..10 {
            self.core.now().await;
            // Asked again and again, a slow computer would never come to rest.
            for _ in 0..50 {
                tokio::time::sleep(Duration::from_millis(20)).await;
                if check(&self.core.status()) {
                    return;
                }
            }
        }
        panic!("asked for {what}, found {:?}", self.core.status());
    }
    async fn rest_or_idle(&self) {
        self.until("the sync to rest", |s| s.state == "idle").await;
    }
    async fn restart_without_trash(self, server: &Server) {
        fs::create_dir(self.dir.path().join("trash")).unwrap();
        let d = self.restart(server, |_| ()).await;
        assert_eq!(d.shown().await, ["My workspace", "Team"]);
    }
    /// Names in the library that belong to other workspaces.
    fn hidden(&self) -> Vec<String> {
        let mut all: Vec<_> = crate::spaces::taken(&self.at(""), &self.core.host.known).into_iter().collect();
        all.sort();
        all
    }
    fn trash(&self) -> Tree {
        list(&self.dir.path().join("trash"))
    }
}

/// Changes a file with the state of the app, as if it had been written at another moment.
fn edit(root: &Path, file: &str, change: impl FnOnce(&mut Value)) {
    let path = root.join("data").join(file);
    let mut value = fs::read(&path).ok().map_or(json!({}), |b| serde_json::from_slice(&b).unwrap());
    change(&mut value);
    fs::write(path, value.to_string()).unwrap();
}

#[tokio::test]
async fn signs_in_syncs_and_signs_out() {
    let server = Server::start().await;
    server.put("a.md", "a");
    let d = Desk::new(&server);
    let status = d.sign_in(&server, "maya").await;
    assert_eq!(d.opened.lock().unwrap().as_slice(), [format!("{}device?user_code=ABCD2345", server.url())]);
    assert_eq!(serde_json::to_value(&status).unwrap()["workspaces"], json!([{ "id": "team", "name": "Team", "role": "owner", "synced": false, "folder": null }]));
    assert!(d.library().is_empty());

    let status = d.core.set_workspace(WS, true).await.unwrap();
    assert!(status.workspaces[0].synced && status.workspaces[0].folder.as_ref().unwrap().ends_with("library/Team"));
    d.until("the first sync", |s| s.last_synced.is_some() && s.state == "idle").await;
    assert_eq!(d.library(), tree([("Team/", ""), ("Team/a.md", "a")]));
    // The watcher notices a change by itself.
    fs::write(d.dir.path().join("library/Team/b.md"), "b").unwrap();
    for _ in 0..300 {
        if server.tree().contains_key("b.md") { break }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(server.tree()["b.md"], "b");
    // The token is only in its own place.
    let data = d.dir.path().join("data");
    assert!(fs::read_to_string(data.join("session")).unwrap().contains("maya-token"));
    let others: String = list(&data).into_iter().filter(|(k, _)| k != "session").map(|(_, v)| v).collect();
    assert!(others.contains("maya") && !others.contains("maya-token") && !format!("{:?}", d.told.lock().unwrap()).contains("maya-token"));

    let status = d.core.sign_out().await;
    assert_eq!((status.state, status.user, status.workspaces.len()), ("signed-out", None, 0));
    assert!(!data.join("session").exists() && !server.with(|c| c.tokens.contains_key("maya-token")));
    assert_eq!(d.library().len(), 3);
    assert!(d.core.set_workspace(WS, true).await.is_err());
}

#[tokio::test]
async fn an_ended_session_goes_on_after_signing_in_again() {
    let server = Server::start().await;
    server.put("a.md", "a");
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    d.core.set_workspace(WS, true).await.unwrap();
    d.until("the first sync", |s| s.last_synced.is_some()).await;
    server.with(|c| c.tokens.clear());
    d.core.now().await;
    let status = d.until("the end of the session", |s| s.state == "signed-out").await;
    assert!(status.error.unwrap().starts_with("Your sign-in has ended.") && !d.dir.path().join("data/session").exists());

    let file = d.dir.path().join("library/Team/a.md");
    fs::write(&file, "a edited meanwhile").unwrap();
    server.writes();
    // Somebody else on this computer: nothing of the first person moves.
    d.sign_in(&server, "ben").await;
    let status = d.until("the first run", |s| s.state == "idle").await;
    assert!(!status.workspaces[0].synced && status.workspaces[0].folder.is_none());
    d.core.set_workspace(WS, true).await.unwrap();
    d.until("the sync of the other person", |s| s.last_synced.is_some()).await;
    assert_eq!(d.library(), tree([("Team/", ""), ("Team/a.md", "a edited meanwhile"), ("Team 2/", ""), ("Team 2/a.md", "a")]));
    assert!(server.writes().is_empty());
    d.core.sign_out().await;

    let status = d.sign_in(&server, "maya").await;
    assert!(status.workspaces[0].synced);
    d.until("the sync of the first person", |s| s.last_synced.is_some()).await;
    assert_eq!(server.tree(), tree([("a.md", "a edited meanwhile")]));
}

#[tokio::test]
async fn starts_again_with_what_was_kept() {
    let server = Server::start().await;
    server.put("a.md", "a");
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    d.core.set_workspace(WS, true).await.unwrap();
    d.until("the first sync", |s| s.last_synced.is_some()).await;
    let Desk { dir, core, .. } = d;
    // The old copy of the app is not there any more.
    drop(core.take().await);
    let copy = tempfile::tempdir().unwrap();
    fs::rename(dir.path().join("library"), copy.path().join("library")).unwrap();
    fs::rename(dir.path().join("data"), copy.path().join("data")).unwrap();

    server.with(|c| c.offline = true);
    let d = desk(&server, copy);
    let status = d.until("the start without a connection", |s| s.state == "offline").await;
    assert!(status.workspaces[0].synced && status.workspaces[0].folder.is_some() && status.user.is_some());
    server.with(|c| c.offline = false);
    server.put("a.md", "a2");
    d.core.now().await;
    d.until("the connection", |s| s.state == "idle").await;
    assert_eq!(d.library()["Team/a.md"], "a2");

    // Taken out of the workspace: the folder stays and is not synced any more.
    server.with(|c| c.roles.remove(&("maya".to_owned(), WS.to_owned())));
    d.core.now().await;
    let status = d.until("the message", |s| s.state == "error").await;
    assert!(status.error.unwrap().starts_with("“Team” is not synced any more.") && status.workspaces.is_empty());
    assert_eq!(d.library().len(), 2);
    // Its folder is a local workspace from then on. With access again, the one of the cloud is there beside it.
    assert_eq!(d.shown().await, ["My workspace", "Team (local)"]);
    server.with(|c| c.roles.insert(("maya".to_owned(), WS.to_owned()), "member".into()));
    d.asking("the access", |s| s.state == "idle" && !s.workspaces.is_empty()).await;
    assert_eq!(d.shown().await, ["My workspace", "Team (local)", "Team (away)"]);
}

#[tokio::test]
async fn the_browser_only_opens_pages_of_the_server() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    for link in ["https://evil.example/device", "http://127.0.0.1:1/device", "javascript:alert(1)", "file:///etc/passwd", "x"] {
        server.with(|c| c.link = Some(link.into()));
        assert!(d.core.sign_in().await.unwrap_err().contains("not opened"), "{link}");
    }
    assert!(d.opened.lock().unwrap().is_empty());
    assert_eq!(d.core.status().state, "signed-out");
    server.with(|c| c.offline = true);
    assert!(d.core.sign_in().await.unwrap_err().contains("can’t be reached"));
}

#[tokio::test]
async fn the_answer_of_the_browser_is_waited_for() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    for (code, words) in [("access_denied", "refused"), ("expired_token", "expired"), ("invalid_grant", "no longer valid")] {
        server.with(|c| c.device = [json!("authorization_pending"), json!(code)].into());
        d.core.sign_in().await.unwrap();
        let status = d.until(code, |s| s.state == "signed-out" && s.error.is_some()).await;
        assert!(status.error.as_ref().unwrap().contains(words) && status.code.is_none(), "{status:?}");
    }
    // Never answered: the code lasts 60 of the short seconds.
    d.core.sign_in().await.unwrap();
    d.until("the end of the code", |s| s.state == "signed-out").await;

    server.with(|c| { c.polled.clear(); c.device = [json!("authorization_pending"), json!("slow_down"), json!("authorization_pending")].into() });
    let status = d.core.sign_in().await.unwrap();
    assert_eq!((status.code.as_deref(), status.link.is_some()), (Some("ABCD2345"), true));
    // Asking again opens the page again and does not begin anew.
    d.core.sign_in().await.unwrap();
    let opened = d.opened.lock().unwrap().clone();
    assert_eq!(opened[opened.len() - 1], opened[opened.len() - 2]);
    while server.with(|c| c.polled.len()) < 4 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let at = server.with(|c| c.polled.clone());
    assert!(at[2] - at[1] >= Duration::from_millis(6 * 20), "one second became six");

    assert_eq!(d.core.cancel().await.state, "signed-out");
    let before = server.with(|c| c.polled.len());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(server.with(|c| c.polled.len()), before);
}

// ---- Workspaces

#[tokio::test]
async fn local_workspaces_are_made_named_and_put_in_the_trash() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    assert_eq!(d.shown().await, ["My workspace"]);
    assert_eq!(d.list().await[0].folder, Some(d.at("").components().collect()));
    d.put("own.md", "own");
    d.put("Sketches/x.md", "an ordinary folder");
    let id = d.core.create(None).await.unwrap();
    d.core.create(None).await.unwrap();
    assert_eq!(d.shown().await, ["My workspace", "New workspace (local)", "New workspace 2 (local)"]);
    d.put("New workspace/a.md", "a");
    // A new name goes for the folder as well, and never into one that is there.
    d.core.rename(&id, "Sketches").await.unwrap();
    let row = d.row("Sketches").await;
    assert_eq!((row.id.as_str(), row.folder.clone()), (id.as_str(), Some(d.at("Sketches 2"))));
    assert!(d.moved.lock().unwrap().contains(&(d.at("New workspace"), Some(d.at("Sketches 2")))));
    assert_eq!(d.hidden(), ["New workspace 2", "Sketches 2"]);
    for (id, name) in [(id.as_str(), " "), (id.as_str(), &"x".repeat(81)), ("nope", "x")] {
        assert!(d.core.rename(id, name).await.is_err());
    }
    d.core.rename("mine", "Desk").await.unwrap();
    assert!(d.core.remove("mine").await.is_err());

    let d = d.restart(&server, |_| ()).await;
    assert_eq!(d.shown().await, ["Desk", "Sketches (local)", "New workspace 2 (local)"]);
    d.core.remove(&id).await.unwrap();
    assert_eq!(d.trash(), tree([("Sketches 2/", ""), ("Sketches 2/a.md", "a")]));
    assert_eq!(d.library(), tree([("own.md", "own"), ("Sketches/", ""), ("Sketches/x.md", "an ordinary folder"), ("New workspace 2/", "")]));
    assert_eq!(d.moved.lock().unwrap().last(), Some(&(d.at("Sketches 2"), None)));
    assert_eq!((d.shown().await.len(), server.with(|c| c.asked)), (2, 0));
}

#[tokio::test]
async fn names_play_no_tricks_with_paths() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    for name in ["../../evil", "/etc/passwd", "..", ".hidden", "CON", "a/b\\c:d", "nul.txt", "node_modules", "😀 Plans?"] {
        let id = d.core.create(Some(name)).await.unwrap();
        let folder = d.row(name).await.folder.unwrap();
        assert_eq!(folder.parent().unwrap(), d.at("").components().collect::<PathBuf>(), "{name}");
        assert!(folder.is_dir() && workspace::check_name(&files::file_name(&folder)).is_ok(), "{folder:?}");
        d.core.rename(&id, "../up").await.unwrap();
        let folder = d.list().await.into_iter().find(|s| s.id == id).unwrap().folder.unwrap();
        assert!(folder.parent() == Some(&d.at("").components().collect::<PathBuf>()) && files::file_name(&folder).starts_with("-up"), "{folder:?}");
    }
    assert_eq!(fs::read_dir(d.dir.path()).unwrap().count(), 3, "nothing beside the library");
}

#[tokio::test]
async fn folders_that_were_changed_outside_are_found_or_said_to_be_gone() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    let (a, b) = (d.core.create(Some("Garden")).await.unwrap(), d.core.create(Some("Letters")).await.unwrap());
    d.put("Garden/a.md", "a");
    // While the app runs.
    fs::rename(d.at("Garden"), d.at("Beds")).unwrap();
    assert_eq!(d.row("Garden").await.folder, Some(d.at("Beds")));
    assert!(d.moved.lock().unwrap().contains(&(d.at("Garden"), Some(d.at("Beds")))));
    // And while it does not.
    let d = d.restart(&server, |root| {
        fs::create_dir(root.join("library/Work")).unwrap();
        fs::rename(root.join("library/Beds"), root.join("library/Work/Beds")).unwrap();
        fs::rename(root.join("library/Letters"), root.join("Letters")).unwrap();
        // Something else that has the name is not touched and is not it.
        fs::create_dir(root.join("library/Letters")).unwrap();
    }).await;
    assert_eq!(d.shown().await, ["My workspace", "Garden (local)", "Letters (local, gone)"]);
    assert_eq!((d.row("Garden").await.folder, d.hidden()), (Some(d.at("Work/Beds")), vec![]));
    assert!(d.core.make_cloud(&b).await.is_err() && d.core.measure(&b).is_err());
    assert!(fs::read_dir(d.at("Letters")).unwrap().next().is_none(), "nothing was made in its place");
    // It comes back.
    fs::rename(d.dir.path().join("Letters"), d.at("Old letters")).unwrap();
    assert_eq!(d.row("Letters").await.folder, Some(d.at("Old letters")));
    // Deleted for good, it can only be taken off the list.
    fs::remove_dir_all(d.at("Old letters")).unwrap();
    d.core.remove(&b).await.unwrap();
    assert_eq!(d.shown().await, ["My workspace", "Garden (local)"]);
    assert!(d.at("Letters").is_dir() && d.trash().is_empty());

    // The folder of another workspace inside one would go to the trash with it.
    d.core.create(Some("Outer")).await.unwrap();
    fs::rename(d.at("Work/Beds"), d.at("Outer/Beds")).unwrap();
    d.list().await;
    assert!(d.core.remove(&d.row("Outer").await.id).await.unwrap_err().contains("“Beds”, is inside"));
    d.core.remove(&a).await.unwrap();
    assert_eq!(d.trash(), tree([("Beds/", ""), ("Beds/a.md", "a")]));
}

#[tokio::test]
async fn who_syncs_already_sees_the_workspace_after_the_update() {
    let server = Server::start().await;
    server.put("a.md", "a");
    server.with(|c| { for (id, name) in [("old", "Old"), ("far", "Far")] { c.roles.insert(("maya".into(), id.into()), "owner".into()); c.names.insert(id.into(), name.into()); } });
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    for id in [WS, "old"] {
        d.core.download(id).await.unwrap();
    }
    d.rest().await;
    d.put("own.md", "own");
    d.put("Old/kept.md", "kept");
    server.writes();
    // As version 0.4.2 wrote it: no list, no paths, and what was switched off is still named.
    let d = d.restart(&server, |root| {
        fs::remove_file(root.join("data/workspaces.json")).unwrap_or_default();
        edit(root, "sync.json", |v| {
            for folder in v["accounts"].as_object_mut().unwrap().values_mut().flat_map(|a| a["folders"].as_object_mut().unwrap().values_mut()) {
                folder.as_object_mut().unwrap().remove("path");
            }
            v["accounts"].as_object_mut().unwrap().values_mut().for_each(|a| a["folders"]["old"]["on"] = json!(false));
        });
    }).await;
    let before = d.library();
    assert_eq!(d.shown().await, ["My workspace", "Far (away)", "Old (away)", "Team"]);
    assert_eq!(d.hidden(), ["Team"]);
    server.put("b.md", "b");
    d.core.now().await;
    d.until("the next change", |_| d.at("Team/b.md").exists()).await;
    d.rest().await;
    // Nothing moved, and nothing was sent.
    fs::remove_file(d.at("Team/b.md")).unwrap();
    assert_eq!((d.library(), server.writes()), (before, vec![]));
    // What was switched off is an ordinary folder, which a new download leaves alone.
    d.core.download("old").await.unwrap();
    assert_eq!(d.row("Old").await.folder, Some(d.at("Old 2")));
    d.rest().await;
    assert_eq!((fs::read_to_string(d.at("Old/kept.md")).unwrap().as_str(), server.with(|c| c.tree("old")).len()), ("kept", 0));
}

#[tokio::test]
async fn two_of_the_same_name_have_folders_of_their_own() {
    let server = Server::start().await;
    server.put("a.md", "from the team");
    server.with(|c| { c.roles.insert(("maya".into(), "other".into()), "owner".into()); c.names.insert("other".into(), "Team".into()); });
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    d.core.create(Some("Team")).await.unwrap();
    d.put("Team/mine.md", "mine");
    let (one, two) = (d.core.download(WS).await.unwrap(), d.core.download("other").await.unwrap());
    assert_eq!(d.core.download(WS).await.unwrap(), one, "asking again changes nothing");
    d.rest().await;
    let folder = |id: &str, all: &[Space]| files::file_name(all.iter().find(|s| s.id == id).unwrap().folder.as_ref().unwrap());
    let all = d.list().await;
    assert_eq!((folder(&one, &all).as_str(), folder(&two, &all).as_str(), d.hidden().len()), ("Team 2", "Team 3", 3));
    assert_eq!(d.library(), tree([("Team/", ""), ("Team/mine.md", "mine"), ("Team 2/", ""), ("Team 2/a.md", "from the team"), ("Team 3/", "")]));
    assert_eq!(server.tree(), tree([("a.md", "from the team")]));
}

#[tokio::test]
async fn a_local_workspace_becomes_one_of_the_cloud() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    let id = d.core.create(Some("Sketch/book")).await.unwrap();
    d.put("Sketch-book/a.md", "a");
    d.put("Sketch-book/docs/b.md", "b");
    d.put("Sketch-book/.hidden", "h");
    fs::File::create(d.at("Sketch-book/film.mov")).unwrap().set_len(client::MAX_FILE + 1).unwrap();
    fs::File::create(d.at("Sketch-book/huge.md")).unwrap().set_len(client::MAX_DOCUMENT + 1).unwrap();
    assert_eq!(d.core.measure(&id), Ok(engine::Measure { files: 2, bytes: 2, large: 1, documents: 1 }));
    assert_eq!(d.core.make_cloud(&id).await, Err("Sign in first.".into()));
    d.sign_in(&server, "maya").await;
    // Refused, or without a connection: nothing changes here.
    server.fault("organization/create", None);
    server.fault("organization/list", None);
    assert!(d.core.make_cloud(&id).await.unwrap_err().contains("can’t be reached. Nothing was changed"));
    assert_eq!(d.shown().await, ["My workspace", "Sketch/book (local)", "Team (away)"]);
    // It had been made all the same, and the next try takes that one.
    let made = d.core.make_cloud(&id).await.unwrap();
    assert_eq!((made.id.as_str(), made.moved.len()), (id.as_str(), 0));
    for name in ["film.mov", "huge.md"] {
        fs::remove_file(d.at("Sketch-book").join(name)).unwrap();
    }
    for _ in 0..500 {
        if server.with(|c| c.tree("made1").len()) == 3 { break }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    d.rest().await;
    assert_eq!(server.with(|c| (c.slugs.len(), c.names["made1"].clone(), c.tree("made1"))), (1, "Sketch-book".into(), tree([("a.md", "a"), ("docs/", ""), ("docs/b.md", "b")])));
    assert_eq!(d.shown().await, ["My workspace", "Sketch-book", "Team (away)"]);
    let row = d.row("Sketch-book").await;
    assert_eq!((row.id, row.folder, row.role.as_deref(), row.state, row.moving), (id, Some(d.at("Sketch-book")), Some("owner"), None, None));
    assert!(server.tree().is_empty() && server.writes().iter().all(|w| w.starts_with("POST") && w.contains("/made1/")));
}

#[tokio::test]
async fn my_workspace_becomes_one_of_the_cloud_and_stays_empty() {
    let server = Server::start().await;
    server.put("team.md", "team");
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    d.core.download(WS).await.unwrap();
    let other = d.core.create(Some("Garden")).await.unwrap();
    d.core.create(Some("Nested")).await.unwrap();
    for (path, text) in [("a.md", "a"), ("docs/b.md", "b"), (".settings", "s"), ("Garden/g.md", "g"), ("Nested/n.md", "n")] {
        d.put(path, text);
    }
    d.rest().await;
    // A copy of a workspace is an ordinary folder, and one that was put into a folder stays a workspace.
    fs::create_dir(d.at("Garden copy")).unwrap();
    for name in [".openpleat-sync", "g.md"] {
        fs::copy(d.at("Garden").join(name), d.at("Garden copy").join(name)).unwrap();
    }
    fs::rename(d.at("Nested"), d.at("docs/Nested")).unwrap();
    assert_eq!(d.row("Nested").await.folder, Some(d.at("docs/Nested")));
    assert_eq!(d.core.measure("mine").unwrap().files, 3);
    server.writes();

    let made = d.core.make_cloud("mine").await.unwrap();
    let mut moved: Vec<_> = made.moved.iter().map(|m| (m.from.clone(), m.to.clone())).collect();
    moved.sort();
    let to = d.at("My workspace");
    assert_eq!(moved, [".settings", "Garden copy", "a.md", "docs"].map(|n| (d.at(n), to.join(n))));
    assert!(moved.iter().all(|(a, b)| d.moved.lock().unwrap().contains(&(a.clone(), Some(b.clone())))));
    for _ in 0..500 {
        if server.with(|c| c.tree("made1").len()) == 5 { break }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(server.with(|c| c.tree("made1")), tree([("Garden copy/", ""), ("Garden copy/g.md", "g"), ("a.md", "a"), ("docs/", ""), ("docs/b.md", "b")]));
    assert_eq!(server.tree(), tree([("team.md", "team")]));
    let all = d.list().await;
    let by = |id: &str| all.iter().find(|s| s.id == id).unwrap();
    assert_eq!((by("mine").kind, by(&made.id).kind, by(&made.id).folder.clone(), by(&other).folder.clone()), ("local", "cloud", Some(to.clone()), Some(d.at("Garden"))));
    assert_eq!(all.iter().find(|s| s.name == "Nested").unwrap().folder, Some(to.join("docs/Nested")));
    assert_eq!(d.hidden(), ["Garden", "My workspace", "Team"]);
    let mut top: Vec<_> = fs::read_dir(d.at("")).unwrap().map(|e| files::file_name(&e.unwrap().path())).collect();
    top.sort();
    assert_eq!(top, d.hidden(), "nothing of its own is left");
}

#[tokio::test]
async fn all_files_move_or_none() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    for i in 0..5 {
        d.put(&format!("{i}.md"), &i.to_string());
    }
    let before = d.library();
    // One of them can't move. A disk that can't take the folder at all is the same case.
    #[cfg(target_os = "macos")]
    {
        let locked = |on: &str| assert!(std::process::Command::new("chflags").arg(on).arg(d.at("3.md")).status().unwrap().success());
        locked("uchg");
        assert!(d.core.make_cloud("mine").await.unwrap_err().starts_with("Your files could not be moved, so they stay where they are."));
        locked("nouchg");
        assert_eq!((d.library(), d.shown().await), (before.clone(), vec!["My workspace".into(), "Team (away)".into()]));
        assert_eq!(server.with(|c| c.tree("made1").len()), 0);
    }
    d.core.make_cloud("mine").await.unwrap();
    assert_eq!(server.with(|c| c.slugs.len()), 1, "the one that was made is used");
    assert_eq!(d.library().len(), before.len() + 1);
    // No name for it, or too many: said, and nothing moves.
    server.with(|c| for i in 0..5 { c.roles.insert(("maya".into(), format!("more{i}")), "owner".into()); });
    d.put("later.md", "later");
    assert_eq!(d.core.make_cloud("mine").await, Err("You have as many workspaces as an account can have.".into()));
    assert!(d.at("later.md").exists());
}

/// Every moment at which the app can end while “My workspace” becomes one of the cloud.
#[tokio::test]
async fn an_interrupted_move_ends_with_one_workspace_and_every_file() {
    for moment in ["asked", "made", "noted", "folder", "some", "all", "registered"] {
        let server = Server::start().await;
        let d = Desk::new(&server);
        d.sign_in(&server, "maya").await;
        for name in ["a.md", "b.md", "docs/c.md"] {
            d.put(name, name);
        }
        d.core.create(Some("Garden")).await.unwrap();
        d.put("Garden/g.md", "g");
        d.rest_or_idle().await;
        let account = format!("{} maya", server.url().origin().ascii_serialization());
        let (slug, mark) = ("the-slug", "0123456789abcdef0123456789abcdef");
        if moment != "asked" {
            server.with(|c| {
                c.slugs.push(("made1".into(), slug.into()));
                c.names.insert("made1".into(), "My workspace".into());
                c.roles.insert(("maya".into(), "made1".into()), "owner".into());
            });
        }
        let d = d.restart(&server, |root| {
            let library = root.join("library");
            edit(root, "workspaces.json", |v| {
                v["asked"] = json!({ "mine": { "account": account, "name": "My workspace", "slug": slug } });
                if !["asked", "made"].contains(&moment) {
                    v["moving"] = json!({ "mark": mark, "account": account, "id": "made1", "name": "My workspace", "names": serde_json::to_value(["a.md", "b.md", "docs"].map(std::ffi::OsString::from)).unwrap() });
                }
            });
            if ["folder", "some", "all", "registered"].contains(&moment) {
                crate::spaces::make(&library, "My workspace", mark).unwrap();
            }
            let moved: &[&str] = match moment { "some" => &["a.md"], "all" | "registered" => &["a.md", "b.md", "docs"], _ => &[] };
            for name in moved {
                fs::rename(library.join(name), library.join("My workspace").join(name)).unwrap();
            }
            if moment == "registered" {
                edit(root, "sync.json", |v| {
                    let of = &mut v["accounts"][account.as_str()];
                    of["folders"]["made1"] = json!({ "mark": mark, "on": true, "path": "My workspace" });
                    of["workspaces"].as_array_mut().unwrap().push(json!({ "id": "made1", "name": "My workspace", "role": "owner" }));
                });
            }
            // Made by the person before the app started again, so it stays.
            if moment == "some" {
                fs::write(library.join("a.md"), "another a").unwrap();
            }
            fs::write(library.join("new.md"), "new").unwrap();
        }).await;
        if ["asked", "made"].contains(&moment) {
            // Nothing had changed here. The next try does not make a second one.
            assert!(d.at("a.md").exists() && d.list().await.iter().all(|s| s.away || s.kind == "local"), "{moment}");
            d.until("the connection", |s| s.state == "idle").await;
            fs::remove_file(d.at("new.md")).unwrap();
            d.core.make_cloud("mine").await.unwrap();
            fs::write(d.at("new.md"), "new").unwrap();
        }
        for _ in 0..500 {
            if server.with(|c| c.tree("made1").len()) == 4 { break }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(server.with(|c| (c.slugs.len(), c.tree("made1"))), (1, tree([("a.md", "a.md"), ("b.md", "b.md"), ("docs/", ""), ("docs/c.md", "docs/c.md")])), "{moment}");
        let mut library = tree([("new.md", "new"), ("Garden/", ""), ("Garden/g.md", "g"), ("My workspace/", ""), ("My workspace/a.md", "a.md"), ("My workspace/b.md", "b.md"), ("My workspace/docs/", ""), ("My workspace/docs/c.md", "docs/c.md")]);
        if moment == "some" {
            library.insert("a.md".into(), "another a".into());
        }
        assert_eq!(d.library(), library, "{moment}");
        assert_eq!(d.shown().await, ["My workspace", "Garden (local)", "My workspace", "Team (away)"], "{moment}");
        let stored: Value = serde_json::from_slice(&fs::read(d.dir.path().join("data/workspaces.json")).unwrap()).unwrap();
        assert_eq!((&stored["moving"], &stored["asked"]), (&json!(null), &json!({})), "{moment}");
        assert!(d.trash().is_empty());
    }
}

#[tokio::test]
async fn a_folder_in_both_lists_ends_in_one() {
    let server = Server::start().await;
    server.put("a.md", "a");
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    let mark = d.core.download(WS).await.unwrap();
    d.rest().await;
    let local = json!([{ "mark": mark, "name": "Team", "path": "Team" }]);
    // It was becoming one of the cloud.
    let d = d.restart(&server, |root| edit(root, "workspaces.json", |v| {
        v["local"] = local.clone();
        v["asked"] = json!({ mark.as_str(): { "account": "x", "name": "Team", "slug": "s" } });
    })).await;
    assert_eq!(d.shown().await, ["My workspace", "Team"]);
    // It was to be kept only here.
    server.writes();
    let d = d.restart(&server, |root| edit(root, "workspaces.json", |v| v["local"] = local.clone())).await;
    assert_eq!(d.shown().await, ["My workspace", "Team (local)", "Team (away)"]);
    fs::remove_file(d.at("Team/a.md")).unwrap();
    d.one_run(&server).await;
    assert_eq!((server.tree().len(), server.writes()), (1, vec![]));
}

#[tokio::test]
async fn kept_only_here_it_is_never_written_or_sent_again() {
    let server = Server::start().await;
    for i in 0..12 {
        server.put(&format!("{i}.md"), &i.to_string());
    }
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    let mark = d.core.download(WS).await.unwrap();
    d.rest().await;
    server.writes();
    assert_eq!(d.core.unsent(&mark).await, Ok(0));
    server.with(|c| c.offline = true);
    d.put("Team/0.md", "changed here");
    fs::remove_file(d.at("Team/1.md")).unwrap();
    assert_eq!(d.core.unsent(&mark).await, Ok(2));
    d.core.keep_local(&mark).await.unwrap();
    server.with(|c| c.offline = false);
    assert_eq!(d.shown().await, ["My workspace", "Team (local)", "Team (away)"]);
    assert_eq!(d.row("Team").await.id, mark);
    let kept = list(&d.at("Team"));
    server.put("0.md", "changed there");
    d.one_run(&server).await;

    // Downloading it again makes another folder, also when everything here was deleted by then.
    let again = d.core.download(WS).await.unwrap();
    assert!(again != mark);
    d.until("the download", |_| d.at("Team 2/9.md").exists()).await;
    d.rest().await;
    assert_eq!((list(&d.at("Team")), list(&d.at("Team 2"))), (kept, server.tree()));
    assert_eq!((server.tree()["0.md"].as_str(), server.writes()), ("changed there", vec![]));
    for i in 2..12 {
        fs::remove_file(d.at(&format!("Team/{i}.md"))).unwrap();
    }
    // The switch the AI apps have does the same.
    d.core.set_workspace(WS, false).await.unwrap();
    assert_eq!(d.shown().await, ["My workspace", "Team (local)", "Team (local)", "Team (away)"]);
    let status = d.core.set_workspace(WS, true).await.unwrap();
    assert!(status.workspaces[0].synced && status.workspaces[0].folder.as_ref().unwrap().ends_with("Team 3"));
    d.rest().await;

    // Made one of the cloud again, it is a new one. What the old one knew must not count.
    server.writes();
    d.core.make_cloud(&mark).await.unwrap();
    for _ in 0..500 {
        if server.with(|c| c.tree("made1").len()) == 1 { break }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    d.rest().await;
    assert_eq!((server.with(|c| c.tree("made1")), list(&d.at("Team"))), (tree([("0.md", "changed here")]), tree([("0.md", "changed here")])));
    assert!(server.tree().len() == 12 && d.trash().is_empty() && server.writes().iter().all(|w| w.starts_with("POST")));
}

#[tokio::test]
async fn removing_from_this_computer_deletes_nothing_in_the_cloud() {
    let server = Server::start().await;
    for i in 0..3 {
        server.put(&format!("{i}.md"), &i.to_string());
    }
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    let mark = d.core.download(WS).await.unwrap();
    d.rest().await;
    server.writes();
    // Without a connection nobody can tell, whatever was last known.
    server.with(|c| c.offline = true);
    assert!(d.core.remove(&mark).await.unwrap_err().contains("can’t be reached, so nobody can tell"));
    assert!(d.at("Team/0.md").exists());
    server.with(|c| c.offline = false);
    // Something the cloud does not take stays, and so does the workspace.
    d.put("Team/bad.md", "refused");
    server.with(|c| for _ in 0..20 { c.faults.push(("POST /api/v1/w/team/files".into(), Some("too-many"))) });
    let why = d.core.remove(&mark).await.unwrap_err();
    assert!(why.starts_with("Some changes have not been sent yet, so “Team” stays. “bad.md” could not be sent."), "{why}");
    assert!(d.at("Team/bad.md").exists() && d.trash().is_empty());
    assert_eq!(d.row("Team").await.kind, "cloud");
    server.with(|c| c.faults.clear());

    // What was not sent yet is sent first, and then the folder goes.
    fs::remove_file(d.at("Team/bad.md")).unwrap();
    d.put("Team/last.md", "last words");
    server.writes();
    d.core.remove(&mark).await.unwrap();
    assert_eq!(server.tree()["last.md"], "last words");
    assert_eq!((d.library().len(), d.trash().len()), (0, 5));
    d.one_run(&server).await;
    let writes = server.writes();
    assert!(server.tree().len() == 4 && writes.iter().all(|w| w.starts_with("POST")), "{writes:?}");
    assert_eq!(d.shown().await, ["My workspace", "Team (away)"]);
    assert!(fs::read_dir(d.dir.path().join("data/sync")).unwrap().next().is_none(), "nothing is known about it any more");
    d.core.download(WS).await.unwrap();
    d.until("the download", |_| list(&d.at("Team")) == server.tree()).await;
}

#[tokio::test]
async fn a_folder_that_lost_its_files_can_still_be_removed_and_downloaded_again() {
    let server = Server::start().await;
    for i in 0..20 {
        server.put(&format!("{i}.md"), &i.to_string());
    }
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    let mark = d.core.download(WS).await.unwrap();
    d.rest().await;
    for i in 0..20 {
        fs::remove_file(d.at(&format!("Team/{i}.md"))).unwrap();
    }
    let status = d.until("the warning", |s| s.state == "error").await;
    assert!(status.error.unwrap().contains("20 of 20 files are gone"));
    assert_eq!(d.row("Team").await.state, Some("error"));
    server.writes();
    d.core.remove(&mark).await.unwrap();
    let mark = d.core.download(WS).await.unwrap();
    d.until("the download", |s| s.state == "idle" && list(&d.at("Team")).len() == 20).await;
    // The whole folder is gone: only forgotten, never made again empty.
    fs::remove_dir_all(d.at("Team")).unwrap();
    d.until("the missing folder", |s| s.state == "error").await;
    let row = d.row("Team").await;
    assert!(row.gone && row.state == Some("error") && !d.at("Team").exists());
    assert!(d.core.keep_local(&mark).await.is_err());
    d.core.remove(&mark).await.unwrap();
    assert_eq!((d.shown().await, server.tree().len(), server.writes()), (vec!["My workspace".into(), "Team (away)".into()], 20, vec![]));
}

#[tokio::test]
async fn a_folder_the_trash_does_not_take_goes_on_syncing() {
    let server = Server::start().await;
    server.put("a.md", "a");
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    let mark = d.core.download(WS).await.unwrap();
    d.rest().await;
    fs::remove_dir(d.dir.path().join("trash")).unwrap();
    assert!(d.core.remove(&mark).await.is_err());
    assert_eq!((d.shown().await, d.row("Team").await.id), (vec!["My workspace".into(), "Team".into()], mark));
    server.put("b.md", "b");
    d.core.now().await;
    d.until("the next change", |_| d.at("Team/b.md").exists()).await;
    d.restart_without_trash(&server).await;
}

#[tokio::test]
async fn signed_out_the_folders_stay_on_the_list() {
    let server = Server::start().await;
    server.put("a.md", "a");
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    let mark = d.core.download(WS).await.unwrap();
    d.rest().await;
    d.core.sign_out().await;
    assert_eq!((d.shown().await, d.hidden()), (vec!["My workspace".into(), "Team (out)".into()], vec!["Team".into()]));
    assert_eq!(d.row("Team").await.folder, Some(d.at("Team")));
    let local = d.core.create(Some("Garden")).await.unwrap();
    d.put("Team/a.md", "changed");
    assert_eq!(d.core.unsent(&mark).await, Ok(1));
    assert!(d.core.remove(&mark).await.unwrap_err().starts_with("Sign in to its account first."));
    for refused in [d.core.rename(&mark, "x").await.is_err(), d.core.create_cloud("x").await.is_err(), d.core.make_cloud(&local).await.is_err()] {
        assert!(refused);
    }
    // Somebody else, who is in the same workspace, gets a folder of their own.
    d.sign_in(&server, "ben").await;
    assert_eq!(d.shown().await, ["My workspace", "Garden (local)", "Team (out)", "Team (away)"]);
    d.core.download(WS).await.unwrap();
    d.rest().await;
    assert_eq!((d.library()["Team/a.md"].as_str(), d.library()["Team 2/a.md"].as_str()), ("changed", "a"));
    // Kept only here without its account, it is not synced when that comes back.
    d.core.keep_local(&mark).await.unwrap();
    d.core.sign_out().await;
    d.sign_in(&server, "maya").await;
    assert_eq!(d.shown().await, ["My workspace", "Garden (local)", "Team (local)", "Team (out)", "Team (away)"]);
    d.one_run(&server).await;
    assert_eq!(server.tree()["a.md"], "a");
}

#[tokio::test]
async fn makes_and_renames_workspaces_of_the_cloud() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    server.fault("organization/create", None);
    // The answer got lost, and the workspace is found instead of made twice.
    let id = d.core.create_cloud(" Garden ").await.unwrap();
    assert_eq!((server.with(|c| c.slugs.len()), d.shown().await), (1, vec!["My workspace".into(), "Garden".into(), "Team (away)".into()]));
    d.put("Garden/a.md", "a");
    d.until("the upload", |_| server.with(|c| c.tree("made1").len()) == 1).await;
    d.core.rename(&id, "Allotment").await.unwrap();
    assert_eq!((server.with(|c| c.names["made1"].clone()), d.row("Allotment").await.folder), ("Allotment".into(), Some(d.at("Garden"))));
    d.core.rename(WS, "Crew").await.unwrap();
    assert_eq!(server.with(|c| c.names[WS].clone()), "Crew");
    assert!(d.core.rename(&id, "a/b\\c").await.is_ok(), "the server decides, and this one takes it");
    server.with(|c| c.roles.insert(("maya".into(), WS.into()), "member".into()));
    d.asking("the new role", |s| s.workspaces.iter().any(|w| w.workspace.role == "member")).await;
    assert!(d.core.rename(WS, "Mine now").await.unwrap_err().contains("Only an owner"));
    // Making another one of the same name is meant, and is another one.
    d.core.create_cloud("Garden").await.unwrap();
    assert_eq!(server.with(|c| c.slugs.len()), 2);
    assert!(d.core.create_cloud("no/slash").await.is_ok());
    assert_eq!(server.with(|c| c.names["made3"].clone()), "no-slash");
    let id = d.row("no-slash").await.cloud.unwrap();
    d.core.browse(&id).unwrap();
    assert_eq!(d.opened.lock().unwrap().last(), Some(&format!("{}w/made3", server.url())));
}

#[tokio::test]
async fn asking_during_a_run_is_not_forgotten() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    d.rest_or_idle().await;
    server.with(|c| c.roles.insert(("maya".into(), WS.into()), "viewer".into()));
    // As a run has it while it is at work.
    let run = d.core.store.clone().lock_owned().await;
    d.core.now().await;
    drop(run);
    d.until("the new role", |s| s.workspaces.iter().any(|w| w.workspace.role == "viewer")).await;
}

#[tokio::test]
async fn tells_how_far_the_first_download_and_upload_are() {
    let server = Server::start().await;
    for i in 0..6 {
        server.put(&format!("{i}.md"), &i.to_string());
    }
    server.mkdir("docs");
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    d.core.download(WS).await.unwrap();
    d.rest().await;
    let seen = |what: &str| -> Vec<(usize, usize)> {
        let mut all: Vec<_> = d.lists.lock().unwrap().iter().flatten().filter_map(|s| s.moving.clone()).filter(|m| m.what == what).map(|m| (m.done, m.of)).collect();
        all.dedup();
        all
    };
    assert_eq!(seen("down"), (0..=6).map(|i| (i, 6)).collect::<Vec<_>>());
    let id = d.core.create(Some("Garden")).await.unwrap();
    for i in 0..4 {
        d.put(&format!("Garden/{i}.md"), &format!("g{i}"));
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    d.core.make_cloud(&id).await.unwrap();
    d.until("the upload", |_| server.with(|c| c.tree("made1").len()) == 4).await;
    d.rest().await;
    let up = seen("up");
    assert!(up.first() == Some(&(0, 4)) && up.last() == Some(&(4, 4)) && up.is_sorted(), "{up:?}");
    let row = d.row("Garden").await;
    assert_eq!((row.moving, row.state), (None, None));
    // It goes on after a restart in the middle, from where it was.
    let d = d.restart(&server, |root| for f in fs::read_dir(root.join("data/sync")).unwrap() {
        edit(root, &format!("sync/{}", files::file_name(&f.unwrap().path())), |v| v["first"] = json!({ "what": "down", "done": 2, "of": 6 }));
    }).await;
    assert_eq!(d.row("Team").await.moving.map(|m| (m.done, m.of)), Some((2, 6)));
}

// ---- A folder of the person's own choice

/// A disk of its own, which can be taken away and connected again.
#[cfg(target_os = "macos")]
struct Disk {
    image: PathBuf,
    at: PathBuf,
}

#[cfg(target_os = "macos")]
impl Disk {
    fn new(dir: &Path) -> Disk {
        let disk = Disk { image: dir.join("disk.dmg"), at: dir.join("Disk") };
        Disk::run(&["create", "-size", "12m", "-fs", "HFS+", "-volname", "Whitepaper test", "-quiet", disk.image.to_str().unwrap()]);
        disk.connect();
        disk
    }
    fn run(args: &[&str]) {
        assert!(std::process::Command::new("hdiutil").args(args).status().unwrap().success(), "{args:?}");
    }
    fn connect(&self) {
        Disk::run(&["attach", "-quiet", "-nobrowse", "-mountpoint", self.at.to_str().unwrap(), self.image.to_str().unwrap()]);
    }
    fn take_away(&self) {
        Disk::run(&["detach", "-quiet", "-force", self.at.to_str().unwrap()]);
    }
}

#[cfg(target_os = "macos")]
impl Drop for Disk {
    fn drop(&mut self) {
        let _ = std::process::Command::new("hdiutil").args(["detach", "-quiet", "-force"]).arg(&self.at).status();
    }
}

impl Desk {
    /// A folder beside the library, as a person has them.
    fn dir(&self, path: &str) -> PathBuf {
        let dir = files::resolve(self.dir.path()).join(path);
        fs::create_dir_all(&dir).unwrap();
        dir
    }
    async fn garden(&self) -> String {
        let id = self.core.create(Some("Garden")).await.unwrap();
        self.put("Garden/a.md", "a");
        self.put("Garden/docs/b.md", "b");
        self.put("Garden/.settings", "s");
        id
    }
    async fn place(&self, id: &str) -> (Option<PathBuf>, bool, bool) {
        let s = self.list().await.into_iter().find(|s| s.id == id).unwrap();
        (s.folder, s.outside, s.gone)
    }
    fn outside(&self) -> Vec<PathBuf> {
        self.core.host.outside.lock().unwrap().iter().map(|(_, p)| p.clone()).collect()
    }
}
fn garden() -> Tree {
    tree([("a.md", "a"), ("docs/", ""), ("docs/b.md", "b"), (".settings", "s")])
}
/// Also hidden files, without the mark.
fn all(dir: &Path) -> Tree {
    let mut found = list(dir);
    for name in fs::read_dir(dir).unwrap().map(|e| files::file_name(&e.unwrap().path())).filter(|n| n.starts_with('.') && n != crate::spaces::MARK) {
        found.insert(name.clone(), fs::read_to_string(dir.join(&name)).unwrap_or_default());
    }
    found
}

#[tokio::test]
async fn a_local_workspace_gets_a_folder_of_the_persons_choice() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    let id = d.garden().await;
    let new = d.dir("Documents/Plans");
    fs::write(new.join("mine.md"), "mine").unwrap();
    assert_eq!(d.core.look_at(&id, Some(&d.at("Garden/../Garden"))).await, Ok(Look::Same));
    assert_eq!(d.core.look_at(&id, Some(&new)).await, Ok(Look::New { from: Some(d.at("Garden")), files: true, full: true }));
    assert_eq!(all(&new).len(), 1, "looking changes nothing");
    // Something of that name is there: nothing moves, and the folder is as it was.
    fs::write(new.join("a.md"), "other").unwrap();
    assert!(d.core.change_place(&id, Some(&new), true).await.unwrap_err().contains("already has something named “a.md”"));
    assert_eq!((all(&d.at("Garden")), all(&new), d.place(&id).await), (garden(), tree([("a.md", "other"), ("mine.md", "mine")]), (Some(d.at("Garden")), false, false)));
    assert!(!new.join(crate::spaces::MARK).exists());
    fs::remove_file(new.join("a.md")).unwrap();

    assert!(d.core.change_place(&id, Some(&new), true).await.is_ok());
    let mut both = garden();
    both.insert("mine.md".into(), "mine".into());
    assert_eq!((all(&new), d.at("Garden").exists()), (both.clone(), false));
    assert_eq!((d.place(&id).await, d.outside(), d.hidden()), ((Some(new.clone()), true, false), vec![new.clone()], vec![]));
    assert!(d.moved.lock().unwrap().contains(&(d.at("Garden"), Some(new.clone()))));
    // The name in the list is one thing, and the folder of the person another.
    d.core.rename(&id, "Allotment").await.unwrap();
    assert_eq!(d.place(&id).await.0, Some(new.clone()));

    // It is there without the library too, and after a restart.
    let d = d.restart_here(&server).await;
    fs::rename(d.at(""), d.dir.path().join("away")).unwrap();
    assert_eq!(d.place(&id).await, (Some(new.clone()), true, false));
    fs::rename(d.dir.path().join("away"), d.dir.path().join("library")).unwrap();

    // From there to another one with what is in it. The files stay, in an ordinary folder.
    let next = d.dir("Next");
    fs::write(next.join("n.md"), "n").unwrap();
    d.core.change_place(&id, Some(&next), false).await.unwrap();
    assert_eq!((all(&new), all(&next), d.place(&id).await.0), (both, tree([("n.md", "n")]), Some(next.clone())));
    assert!(!new.join(crate::spaces::MARK).exists());
    // And back to the library, where the name is that of the workspace.
    d.core.change_place(&id, None, true).await.unwrap();
    assert_eq!((d.place(&id).await, all(&d.at("Allotment")), all(&next)), ((Some(d.at("Allotment")), false, false), tree([("n.md", "n")]), Tree::new()));
    assert_eq!((d.outside(), d.hidden()), (vec![], vec!["Allotment".to_string()]));
    assert_eq!(d.core.look_at(&id, None).await, Ok(Look::Same));
}

#[tokio::test]
async fn a_folder_that_somebody_needs_is_refused() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    let (a, b) = (d.garden().await, d.core.create(Some("Letters")).await.unwrap());
    let own = d.dir("Letters");
    d.core.change_place(&b, Some(&own), true).await.unwrap();
    let theirs = d.dir("Theirs");
    crate::spaces::put_mark(&theirs, "of another computer").unwrap();
    let inner = d.dir("library/plain/deep");
    d.dir("home");
    for (path, why) in [
        (own.clone(), "already the folder of “Letters”"), (d.dir("Letters/inside"), "inside the folder of “Letters”"), (inner, "inside the folder of “My workspace”"), (d.at(""), "“My workspace”"),
        (d.dir("home"), "home folder"), (d.dir("data/x"), "its own data"), (theirs, "already belongs to another workspace"), (d.dir("library/Garden/docs"), "inside the current one"), (d.dir("nope").join("nope"), "is not a folder"),
    ] {
        let why_not = d.core.change_place(&a, Some(&path), true).await.unwrap_err();
        assert!(why_not.contains(why), "{path:?}: {why_not}");
    }
    assert_eq!((all(&d.at("Garden")), d.place(&a).await.0), (garden(), Some(d.at("Garden"))));
    assert!(d.core.change_place("mine", Some(&d.dir("x")), true).await.is_err());
    // Another workspace inside it would lose its place.
    fs::rename(d.at("plain"), d.at("Garden/plain")).unwrap();
    let c = d.core.create(Some("Inner")).await.unwrap();
    fs::rename(d.at("Inner"), d.at("Garden/plain/Inner")).unwrap();
    d.list().await;
    assert!(d.core.change_place(&a, Some(&d.dir("y")), true).await.unwrap_err().contains("“Inner”, is inside"));
    assert!(all(&d.dir("y")).is_empty() && !d.dir("y").join(crate::spaces::MARK).exists() && !d.place(&c).await.2);
}

#[tokio::test]
async fn a_chosen_folder_that_is_gone_is_pointed_to_again() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    let id = d.garden().await;
    let new = d.dir("Plans");
    d.core.change_place(&id, Some(&new), true).await.unwrap();
    // Renamed in Finder, with something else in its place.
    let moved = d.dir("").join("Plans of 2027");
    fs::rename(&new, &moved).unwrap();
    d.dir("Plans");
    fs::write(new.join("private.md"), "p").unwrap();
    assert_eq!((d.place(&id).await, d.outside()), ((None, true, true), vec![]));
    let row = d.list().await.into_iter().find(|s| s.id == id).unwrap();
    assert_eq!(row.place, Some(new.clone()));
    // Nothing is made for it, and it can't be moved or uploaded.
    assert_eq!(all(&new), tree([("private.md", "p")]));
    assert!(d.core.change_place(&id, None, true).await.is_err() && d.core.make_cloud(&id).await.is_err());
    // The folder with its mark needs no question, and another one does.
    let other = d.dir("Copy");
    assert_eq!(d.core.look_at(&id, Some(&other)).await, Ok(Look::New { from: None, files: false, full: false }));
    assert_eq!(d.core.look_at(&id, Some(&moved)).await, Ok(Look::Found));
    d.core.change_place(&id, Some(&moved), false).await.unwrap();
    assert_eq!((d.place(&id).await, all(&moved)), ((Some(moved.clone()), true, false), garden()));
    assert_eq!(d.moved.lock().unwrap().last(), Some(&(new.clone(), Some(moved.clone()))));

    // Also when somebody put it into the library, or took one out of there.
    fs::rename(&moved, d.at("Back")).unwrap();
    assert!(d.place(&id).await.2);
    d.core.change_place(&id, Some(&d.at("Back")), false).await.unwrap();
    assert_eq!((d.place(&id).await, d.hidden()), ((Some(d.at("Back")), false, false), vec!["Back".to_string()]));
    let out = d.dir("").join("Out");
    fs::rename(d.at("Back"), &out).unwrap();
    assert!(d.place(&id).await.2);
    d.core.change_place(&id, Some(&out), false).await.unwrap();
    assert_eq!(d.place(&id).await, (Some(out.clone()), true, false));
    // Gone for good, it goes on with a folder without the mark, after the question.
    fs::remove_dir_all(&out).unwrap();
    d.core.change_place(&id, Some(&other), false).await.unwrap();
    assert_eq!(d.place(&id).await, (Some(other.clone()), true, false));

    d.core.remove(&id).await.unwrap();
    assert!(!other.exists() && d.dir.path().join("trash/Copy").exists() && d.shown().await == ["My workspace"]);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_folder_on_another_disk_comes_and_goes_with_it() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    let disk = Disk::new(d.dir.path());
    let id = d.garden().await;
    let new = files::resolve(&disk.at).join("Garden");
    fs::create_dir(&new).unwrap();
    assert!(d.core.change_place(&id, Some(&disk.at), true).await.unwrap_err().contains("a whole disk"));
    // It does not fit: everything is where it was, and nothing is left there.
    fs::File::create(d.at("Garden/z film.mov")).unwrap().write_all(&vec![7; 20 << 20]).unwrap();
    let why = d.core.change_place(&id, Some(&new), true).await.unwrap_err();
    assert!(why.contains("they stay where they are. The disk is full"), "{why}");
    fs::remove_file(d.at("Garden/z film.mov")).unwrap();
    assert_eq!((all(&d.at("Garden")), fs::read_dir(&new).unwrap().count(), d.place(&id).await.0), (garden(), 0, Some(d.at("Garden"))));

    d.core.change_place(&id, Some(&new), true).await.unwrap();
    assert_eq!((all(&new), d.at("Garden").exists(), d.place(&id).await), (garden(), false, (Some(new.clone()), true, false)));
    disk.take_away();
    assert_eq!(d.place(&id).await, (None, true, true));
    assert!(!new.exists(), "no empty folder in its place");
    disk.connect();
    assert_eq!((d.place(&id).await, d.outside()), ((Some(new.clone()), true, false), vec![new.clone()]));
    // And home again, over the border of the disks.
    d.core.change_place(&id, None, true).await.unwrap();
    assert_eq!((all(&d.at("Garden")), all(&new)), (garden(), Tree::new()));
}

/// Every moment at which the app can end while files move to another folder.
#[tokio::test]
async fn an_interrupted_change_of_the_folder_loses_nothing() {
    for moment in ["noted", "some", "all", "copying", "done"] {
        let server = Server::start().await;
        let d = Desk::new(&server);
        let id = d.garden().await;
        let (from, to) = (d.at("Garden"), d.dir("Plans"));
        fs::write(to.join("mine.md"), "mine").unwrap();
        if moment == "done" {
            // Everything had arrived and was noted. Originals on another disk may be left.
            d.core.change_place(&id, Some(&to), true).await.unwrap();
            d.put("Garden/a.md", "a");
        }
        let d = d.restart_at(&server, || {
            if moment == "done" { return }
            crate::spaces::put_mark(&to, &id).unwrap();
            let moved: &[&str] = match moment { "some" => &["a.md"], "all" => &["a.md", "docs", ".settings"], _ => &[] };
            moved.iter().for_each(|n| fs::rename(from.join(n), to.join(n)).unwrap());
            if moment == "copying" {
                fs::create_dir(to.join(library::HALF)).unwrap();
                fs::write(to.join(library::HALF).join("a.md"), "half").unwrap();
            }
        }, |book| if moment != "done" { book["shift"] = json!({ "mark": id, "from": from, "to": to, "names": serde_json::to_value(["a.md", "docs", ".settings"].map(std::ffi::OsString::from)).unwrap(), "made": false }) }).await;
        let place = d.place(&id).await;
        if moment == "done" {
            assert_eq!((place.0, all(&to).len()), (Some(to), 5));
            continue;
        }
        assert_eq!((place, all(&from), all(&to)), ((Some(from.clone()), false, false), garden(), tree([("mine.md", "mine")])), "{moment}");
        assert!(!to.join(crate::spaces::MARK).exists() && !to.join(library::HALF).exists());
        // And it can be done again.
        d.core.change_place(&id, Some(&to), true).await.unwrap();
        assert_eq!(all(&to).len(), 5, "{moment}");
    }
}

#[tokio::test]
async fn one_outside_the_library_moves_there_to_become_one_of_the_cloud() {
    let server = Server::start().await;
    let d = Desk::new(&server);
    d.sign_in(&server, "maya").await;
    let id = d.garden().await;
    let new = d.dir("Plans");
    d.core.change_place(&id, Some(&new), true).await.unwrap();
    d.put("Garden/in the way.md", "x");
    // The cloud can't be reached: nothing has changed here.
    server.fault("organization/create", None);
    server.fault("organization/list", None);
    assert!(d.core.make_cloud(&id).await.is_err());
    assert_eq!((d.place(&id).await, all(&new)), ((Some(new.clone()), true, false), garden()));

    d.core.make_cloud(&id).await.unwrap();
    let row = d.row("Garden").await;
    assert_eq!((row.kind, row.folder, row.outside, all(&new)), ("cloud", Some(d.at("Garden 2")), false, Tree::new()));
    assert!(d.moved.lock().unwrap().contains(&(new.clone(), Some(d.at("Garden 2")))));
    for _ in 0..500 {
        if server.with(|c| c.tree("made1").len()) == 3 { break }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(server.with(|c| (c.slugs.len(), c.tree("made1"))), (1, tree([("a.md", "a"), ("docs/", ""), ("docs/b.md", "b")])));
    // Those of the cloud keep their place. Kept only here, it can have another one again.
    assert!(d.core.change_place(&id, Some(&new), true).await.is_err());
    d.rest().await;
    d.core.keep_local(&id).await.unwrap();
    d.core.change_place(&id, Some(&new), true).await.unwrap();
    assert_eq!(all(&new), garden());
    server.writes();
    d.one_run(&server).await;
    assert_eq!((server.writes(), server.with(|c| c.tree("made1").len())), (vec![], 3));
}
