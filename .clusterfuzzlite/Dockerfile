FROM gcr.io/oss-fuzz-base/base-builder-javascript@sha256:2a0aa708c5e9fdaef144a2d3d9ba09aafd484f0e51a8725452ad1b995bb42003
COPY . $SRC/server
WORKDIR $SRC/server
COPY .clusterfuzzlite/build.sh $SRC/build.sh
