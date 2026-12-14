FROM gcr.io/oss-fuzz-base/base-builder-javascript@sha256:585d97335a3ccaa8c298b3397f479f0a3801d3873a0b74c9f7fce411d0e0a917
COPY . $SRC/server
WORKDIR $SRC/server
COPY .clusterfuzzlite/build.sh $SRC/build.sh
