# Factory worker for this repo: factory-base plus Node 22 (same version as ./Dockerfile).
# factory-base is built by the factory and must be glibc-based, like the node stage below.
ARG FACTORY_BASE=factory-base
FROM node:22.23.5-bookworm-slim AS node

FROM ${FACTORY_BASE}
COPY --from=node /usr/local/bin/ /usr/local/bin/
COPY --from=node /usr/local/lib/node_modules/ /usr/local/lib/node_modules/
RUN node --version && npm --version
