# Browser Agent on Render (free tier)

## Deploy
1. Push this folder to a GitHub repo.
2. Render -> New -> Web Service -> pick repo -> Runtime: Docker -> Instance: Free.
3. Add env var `API_KEY` = a long random secret.
4. Deploy. Check `https://YOUR-APP.onrender.com/health` returns `ok`.

## Use
export BROWSER_URL=https://YOUR-APP.onrender.com
export BROWSER_KEY=your-secret
./cl goto https://example.com
./cl shot page.png
./cl elements
./cl click 3

## Give it to your AI agent
Tell the agent (e.g. Claude Code): "Use ./cl to browse. Run `cl goto`, then
`cl elements` to see clickable ids, `cl click <id>`, and `cl shot x.png` then
view the png to see the page."

## Free-tier limits
- Sleeps after 15 min idle; first request takes ~50s to wake.
- 512 MB RAM: one page only, avoid huge --full screenshots.
- No persistent disk: cookies/logins are lost on restart.
