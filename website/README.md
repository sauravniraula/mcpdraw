# MCPDraw website

Plain HTML and CSS on Cloudflare Pages, at https://mcpdraw.pages.dev. The web version of the app is at the same address: `functions/` passes on to its Worker (`cloud/`) what `public/_routes.json` lists. A new page of the app needs a line there.

The Linux links in `public/index.html` point to the release on GitHub and name its version.

```sh
gh release download v0.5.1 -p '*.dmg' -D src-tauri/target/release/bundle/dmg --clobber   # the published Mac installer
node website/build.mjs
cd website && npx wrangler pages deploy --branch main
```

`old/` is what is left at https://openpleat.pages.dev, the address until 0.4.6: it answers older desktop apps and connected AI apps, and leads every page to the new address. It only has to be deployed when it changes: `cd website/old && npx wrangler pages deploy --branch main`.
