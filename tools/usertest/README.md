# Synthetic user-test driver

Used for the "test-user" loop: a tester agent only sees screenshots and an inventory of on-screen elements.

```bash
npm run build
mkdir -p /tmp/srv && ln -sfn "$PWD/dist" /tmp/srv/3DSoundViz && (cd /tmp/srv && python3 -m http.server 8080 &)
node tools/usertest/drive.cjs out.png "text:Open output" "key:b" "select:No audio (BPM clock)=Mic / line in"
```

Steps: `text:Label`, `xy:X,Y`, `dblxy:X,Y`, `key:Space`, `type:words`, `select:<shown text>=<option>`, `wait:ms`. Needs Playwright's Chromium (SwiftShader flags are set, so fps in tests is not representative).
