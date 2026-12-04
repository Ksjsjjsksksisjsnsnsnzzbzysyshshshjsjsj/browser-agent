FROM mcr.microsoft.com/playwright:v1.49.0-jammy
WORKDIR /app

COPY package.json .
RUN npm install --omit=dev \
 && npx patchright install chromium \
 && npm cache clean --force

COPY server.js cf.js ./
ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# HEADFUL=1 -> real window under Xvfb (better pass rate, ~80MB more RAM)
CMD ["sh","-c","if [ \"$HEADFUL\" = \"1\" ]; then exec xvfb-run -a -s '-screen 0 1366x768x24' node server.js; else exec node server.js; fi"]
