# Release process

Public preview releases may be published after maintainer approval, passing source gates and transparent disclosure of remaining live-account gaps. Stable releases require a separate real-account acceptance.

## Local gate

1. Build userscript with tools/build.py.
2. Run Node and Python tests.
3. Run tools/check_release.py --source, then --staged after staging the exact allowlist.
4. Build the static site with tools/build_site.py. Inspect site-dist/ and verify its manifest.
5. Review Git history and staged files, author identity, licenses, security claims and real-account acceptance.
6. Keep captures, screenshots, transfer bundles, browser profiles and local verification out of the repository.

## GitHub Pages (after explicit approval)

GitHub Pages can publish a branch/folder or a custom Actions artifact. This project uses the latter design: generate site-dist/ from site/ and the verified dist userscript. The site contains only public documentation and an installation file, never user data. The active manual deployment workflow is .github/workflows/pages.yml. The example remains a reference.

After approval, select GitHub Actions as the Pages source and manually dispatch the reviewed workflow on main with approval=PUBLISH. Check GitHub's visibility behavior: a Pages site may be publicly accessible even when its repository is private.

The install URL becomes meaningful only after deployment; do not invent it before a site actually exists.

Official reference: https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site


## v0.6 packaging

Run python -B tools/package_release.py --committed after committing the reviewed tree and passing the release gate to generate a source-only ZIP, portable user kit, userscript and release-manifest.json in a new release-dist version directory. It refuses to overwrite an existing version directory. It does not publish. All Actions in the active test and Pages workflows are pinned to reviewed commit SHAs. See [中文发布流程](RELEASING.zh-CN.md).