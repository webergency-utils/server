FROM gcr.io/oss-fuzz-base/base-builder-javascript@sha256:61f1f4753b119b9d45c35f09f857a464a1c1ad9c6489d86f46e03775e1acef6b
COPY . $SRC/server
WORKDIR $SRC/server
COPY .clusterfuzzlite/build.sh $SRC/build.sh
