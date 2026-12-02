package tracker

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"strconv"
	"syscall"
)

// FailureClass names why one attempt failed, for a log line and nothing else: the HTTP status
// ("http_503") when a response came back, otherwise the class of the transport error. It never
// returns the error's text, which can carry the request URL.
func FailureClass(status int, err error) string {
	if err == nil {
		return "http_" + strconv.Itoa(status)
	}
	var dns *net.DNSError
	var record tls.RecordHeaderError
	var cert *tls.CertificateVerificationError
	var ne net.Error
	switch {
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.As(err, &dns):
		return "dns"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "conn_refused"
	case errors.Is(err, syscall.ECONNRESET), errors.Is(err, syscall.EPIPE):
		return "conn_reset"
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF):
		return "eof"
	case errors.As(err, &record), errors.As(err, &cert):
		return "tls"
	case errors.As(err, &ne) && ne.Timeout():
		return "timeout"
	default:
		return "transport_other"
	}
}
