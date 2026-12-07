# INX script sandbox (SB): Node 24 + PineTS 0.13.1 (pinned by package-lock), nothing else.
# Built by the deployment pipeline on a build host (third-party packages are not installed or run on developer machines),
# with the classic builder (the host has no buildx, so no RUN --mount):
#   docker build --pull=false -t <image>:<rev> - < <context>.tar
# The deployment pipeline packages this directory as the build context (only this directory's sources plus files.sha256);
# npm fetches the locked packages here (integrity checked against package-lock.json) in the build stage.
# pinets-build/ is the shared PineTS build (contracts/pinets-build, vendored byte for byte): it bundles PineTS's
# own parser (pineToJS) into dist/pine-ast.mjs for the whitelist; the bundle must hash to the value the portal build uses.
ARG NODE_IMAGE=node:24.21.0-bookworm-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20

FROM ${NODE_IMAGE} AS build
ENV PINE_AST_SHA256=bb14bb45d5b8719696d7965d5256648fd4f7b97a21c6217ca70650e8a0dcc422
WORKDIR /opt/pine
COPY . /opt/pine/
RUN sha256sum --check --strict --quiet files.sha256 \
    && npm ci --ignore-scripts --omit=dev --no-audit --no-fund \
    && test "$(node -p "require('./node_modules/pinets/package.json').version")" = 0.13.1 \
    && cd pinets-build \
    && npm ci --ignore-scripts --no-audit --no-fund \
    && npm run build \
    && echo "$PINE_AST_SHA256  dist/pine-ast.mjs" | sha256sum --check --strict \
    && node whitelist.mjs fixtures/ma_cross.pine \
    && ! node whitelist.mjs fixtures/bad.pine \
    && rm -rf node_modules srcx dist/.ast-entry.ts

FROM ${NODE_IMAGE}
# npm, corepack and yarn are not needed at run time; drop them so the image is node + the runner.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
        /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
    && mkdir -p /opt/pine /run/pine && chown 65532:65532 /run/pine
WORKDIR /opt/pine
COPY --from=build /opt/pine /opt/pine
RUN rm -f /opt/pine/Dockerfile && chmod -R a-w /opt/pine

ENV NODE_ENV=production PINE_SOCKET=/run/pine/pine.sock
USER 65532:65532
CMD ["node", "/opt/pine/server.mjs"]
