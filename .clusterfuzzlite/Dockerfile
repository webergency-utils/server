FROM gcr.io/oss-fuzz-base/base-builder-javascript@sha256:f73221fe6e9e29c4ba75b55c6b7e3a83d4193362aec12b2b840027923fbac015
COPY . $SRC/server
WORKDIR $SRC/server
COPY .clusterfuzzlite/build.sh $SRC/build.sh
