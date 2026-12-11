FROM golang:1.27.5-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /payment .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /payment /payment
USER nonroot
EXPOSE 8080
ENTRYPOINT ["/payment"]
