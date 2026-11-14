# Geyser Standalone: translates Bedrock (UDP 19132) to Java for the gatekeeper on 127.0.0.1:25565.
# Build from the repo root:  docker build -f apps/geyser/Dockerfile .
# Bedrock resource pack for WorldSmith games (lucky block textures), zipped as an .mcpack.
FROM alpine:3.20 AS pack
RUN apk add --no-cache zip
COPY apps/geyser/content/packs/worldsmith /pack
RUN cd /pack && zip -qrX /worldsmith.mcpack .

FROM eclipse-temurin:21-jre-alpine

# Fallback build, verified by hash at build time. The entrypoint keeps Geyser current on its own
# (newest build from GeyserMC, hash-checked); this one is used only when that download fails.
ARG GEYSER_URL=https://download.geysermc.org/v2/projects/geyser/versions/2.12.1/builds/1302/downloads/standalone
ARG GEYSER_SHA256=ccafefeb8f5447396bfc8e5411e5476c59fb84de3b99196b8d1b7de3306e92c8
RUN apk add --no-cache jq && mkdir -p /opt/geyser \
 && wget -qO /opt/geyser/Geyser-Standalone.jar "$GEYSER_URL" \
 && echo "$GEYSER_SHA256  /opt/geyser/Geyser-Standalone.jar" | sha256sum -c -

RUN adduser -D -u 1000 geyser && mkdir -p /geyser && chown geyser /geyser
COPY apps/geyser/entrypoint.sh /entrypoint.sh
COPY apps/geyser/config.yml /opt/geyser/config.yml
# Custom content: Bedrock pack + Geyser block mappings (installed fresh by the entrypoint).
COPY --from=pack /worldsmith.mcpack /opt/geyser/packs/worldsmith.mcpack
COPY apps/geyser/content/custom_mappings /opt/geyser/custom_mappings
WORKDIR /geyser
USER geyser
ENTRYPOINT ["/bin/sh", "/entrypoint.sh"]
