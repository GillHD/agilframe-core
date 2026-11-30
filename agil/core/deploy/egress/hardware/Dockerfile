ARG UPSTREAM_RUNTIME=livekit/egress:v1.15.0
FROM livekit/egress-templates:sha-19e0a7e AS templates
FROM golang:1.26.8 AS go
FROM livekit/gstreamer:1.24.13-dev AS build

ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local
COPY --from=go /usr/local/go /usr/local/go
WORKDIR /workspace
RUN git init . && git fetch --depth=1 https://github.com/livekit/egress.git 171423b0b3e7c6531de270b16f1db4f7a6bd2084 \
    && git -c advice.detachedHead=false checkout FETCH_HEAD
RUN go mod download || go mod download || go mod download
COPY --from=templates /workspace/build/ ./cmd/server/templates/
COPY h264_hardware.go ./pkg/pipeline/builder/h264_hardware.go
COPY livekit-h264.patch /tmp/livekit-h264.patch
COPY livekit-cpu-policy.patch /tmp/livekit-cpu-policy.patch
RUN git apply /tmp/livekit-h264.patch /tmp/livekit-cpu-policy.patch \
    && CGO_ENABLED=1 go build -trimpath -o /tmp/agil-egress ./cmd/server

FROM ${UPSTREAM_RUNTIME}
USER root
RUN apt-get update && apt-get install -y --no-install-recommends libva-drm2 libvpl2 mesa-va-drivers \
    && if [ "$(dpkg --print-architecture)" = amd64 ]; then apt-get install -y --no-install-recommends intel-media-va-driver libmfx-gen1.2; fi \
    && mkdir /tmp/encoder-plugins && cd /tmp/encoder-plugins \
    && apt-get download gstreamer1.0-plugins-bad libgstreamer-plugins-bad1.0-0 \
    && for package in *.deb; do dpkg-deb -x "$package" unpacked; done \
    && cd unpacked && find usr/lib \( -name libgstva.so -o -name libgstqsv.so -o -name "libgstva-1.0.so*" \) -exec cp -a --update=none --parents {} / \; \
    && cd / && rm -rf /tmp/encoder-plugins /var/lib/apt/lists/*
COPY --from=build /tmp/agil-egress /usr/bin/egress
COPY --from=build /workspace/LICENSE /workspace/NOTICE /usr/share/doc/agil-egress-upstream/
USER egress
