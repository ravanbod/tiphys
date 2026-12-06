package kubeaccess

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/remotecommand"
	utilexec "k8s.io/client-go/util/exec"

	"tiphys/internal/application"
	"tiphys/internal/domain"
)

// maxFileStderr bounds what a failed file command may report.
const maxFileStderr = 4 << 10

// readFileCommand prints one file. The path is an argument of cat, so no
// shell ever parses it.
func readFileCommand(path string) []string { return []string{"cat", "--", path} }

// writeFileScript writes stdin to "$1" and fails unless exactly "$2" bytes
// arrived: some container runtimes close an exec's stdin early, which would
// otherwise leave a truncated file and a clean exit.
const writeFileScript = `cat > "$1" || exit
n=$(wc -c < "$1") || exit
n=$((n))
[ "$n" -eq "$2" ] || { echo "only $n of $2 bytes reached the container (its runtime closed the upload early)" >&2; exit 1; }`

// writeFileCommand writes stdin to one file of size bytes. The path reaches
// the shell as "$1", never as part of the script, and without overwrite the
// shell's noclobber refuses an existing file.
func writeFileCommand(path string, size int64, overwrite bool) []string {
	script := "set -C\n" + writeFileScript
	if overwrite {
		script = writeFileScript
	}
	return []string{"/bin/sh", "-c", script, "tiphys-upload", path, strconv.FormatInt(size, 10)}
}

// ReadFile copies one file of a regular container of a workload's pod to dst.
func (a *Access) ReadFile(ctx context.Context, actor application.KubeActor, w application.KubeWorkloadTarget, pod, container, path string, limit int64, dst io.Writer) (int64, error) {
	if !domain.ValidFilePath(path) {
		return 0, fmt.Errorf("%w: path", application.ErrInvalidName)
	}
	if limit <= 0 {
		return 0, errors.New("read file: the limit must be positive")
	}
	c, err := a.openContainer(ctx, actor, w, pod, container)
	if err != nil {
		return 0, err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	out := &cappedWriter{w: dst, left: limit, stop: cancel}
	err = a.runFileCommand(ctx, c, w, pod, container, readFileCommand(path), nil, out)
	switch {
	case out.err != nil:
		return out.n, fmt.Errorf("read file: %w", out.err)
	case out.full:
		return out.n, application.ErrFileTooLarge
	}
	return out.n, err
}

// WriteFile writes the size bytes of src to one file of a regular container
// of a workload's pod.
func (a *Access) WriteFile(ctx context.Context, actor application.KubeActor, w application.KubeWorkloadTarget, pod, container, path string, size int64, overwrite bool, src io.Reader) error {
	if !domain.ValidFilePath(path) {
		return fmt.Errorf("%w: path", application.ErrInvalidName)
	}
	if size < 0 {
		return errors.New("write file: negative size")
	}
	c, err := a.openContainer(ctx, actor, w, pod, container)
	if err != nil {
		return err
	}
	return a.runFileCommand(ctx, c, w, pod, container, writeFileCommand(path, size, overwrite), io.LimitReader(src, size), nil)
}

// runFileCommand runs a file command without a TTY and turns its failure in
// the container into a *FileError carrying what it wrote to stderr.
func (a *Access) runFileCommand(ctx context.Context, c *clients, w application.KubeWorkloadTarget, pod, container string, cmd []string, stdin io.Reader, stdout io.Writer) error {
	req := c.kube.CoreV1().RESTClient().Post().
		Resource("pods").Namespace(w.Namespace).Name(pod).SubResource("exec").
		VersionedParams(&corev1.PodExecOptions{
			Container: container,
			Command:   cmd,
			Stdin:     stdin != nil,
			Stdout:    stdout != nil,
			Stderr:    true,
		}, scheme.ParameterCodec)
	exec, err := remotecommand.NewSPDYExecutor(c.cfg, "POST", req.URL())
	if err != nil {
		return a.fail("build exec", w.Cluster, err)
	}
	var msg bytes.Buffer
	stderr := &cappedWriter{w: &msg, left: maxFileStderr}
	err = exec.StreamWithContext(ctx, remotecommand.StreamOptions{Stdin: stdin, Stdout: stdout, Stderr: stderr})
	var exit utilexec.ExitError
	if errors.As(err, &exit) {
		reason := strings.TrimSpace(msg.String())
		if reason == "" {
			reason = fmt.Sprintf("the command exited with code %d", exit.ExitStatus())
		}
		return &application.FileError{Reason: reason}
	}
	return a.fail("file command", w.Cluster, err)
}

// cappedWriter passes at most left bytes on to w. Beyond that, or once w
// fails, it calls stop and drops the rest: client-go would log a failed
// write and keep the stream open.
type cappedWriter struct {
	w    io.Writer
	left int64
	n    int64
	full bool
	err  error
	stop func()
}

func (c *cappedWriter) Write(p []byte) (int, error) {
	if c.full || c.err != nil {
		return len(p), nil
	}
	chunk := p
	if int64(len(chunk)) > c.left {
		chunk = chunk[:c.left]
		c.full = true
	}
	n, err := c.w.Write(chunk)
	c.n += int64(n)
	c.left -= int64(n)
	if err != nil {
		c.err = err
	}
	if (c.full || c.err != nil) && c.stop != nil {
		c.stop()
	}
	return len(p), nil
}
