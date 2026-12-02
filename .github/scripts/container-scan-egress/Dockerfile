# Fixture for container-scan-selftest.yml: an empty image that runs as a fixed non-root uid and declares a
# healthcheck, so the reusable workflow's two jobs have something to lint and to build.
FROM scratch
USER 65532:65532
HEALTHCHECK CMD ["/healthy"]
