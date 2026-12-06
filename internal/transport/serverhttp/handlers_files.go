package serverhttp

import (
	"io"
	"mime"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"tiphys/internal/application"
)

func (h *Handler) fileRequest(c *gin.Context) (application.FileRequest, bool) {
	ref, ok := h.workloadRef(c)
	if !ok {
		return application.FileRequest{}, false
	}
	return application.FileRequest{
		Cluster: c.Param("cluster"), Namespace: c.Param("ns"), Workload: ref, Pod: c.Param("pod"),
		Container: c.Query("container"), Path: c.Query("path"),
	}, true
}

// attachment is the Content-Disposition of a file sent under its own name.
func attachment(name string) string {
	return mime.FormatMediaType("attachment", map[string]string{"filename": name})
}

// DownloadFile sends one file of a container. The whole file was read and its
// copy stored before the first byte is sent.
func (h *Handler) DownloadFile(c *gin.Context) {
	req, ok := h.fileRequest(c)
	if !ok {
		return
	}
	d, err := h.svc.Files.Download(c.Request.Context(), principal(c), req)
	if err != nil {
		h.writeError(c, err)
		return
	}
	defer d.Close()
	c.DataFromReader(http.StatusOK, d.Size, "application/octet-stream", d.Body(), map[string]string{
		"Content-Disposition": attachment(d.Name),
		"X-Tiphys-Sha256":     d.SHA256,
	})
}

// UploadFile writes the raw request body to one file of a container.
func (h *Handler) UploadFile(c *gin.Context) {
	req, ok := h.fileRequest(c)
	if !ok {
		return
	}
	up, err := h.svc.Files.Upload(c.Request.Context(), principal(c), req, queryBool(c, "overwrite"), c.Request.Body)
	if err != nil {
		h.writeError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"bytes": up.Size, "sha256": up.SHA256})
}

// AuditFileCopy sends the stored copy of the file a transfer event records.
func (h *Handler) AuditFileCopy(c *gin.Context) {
	id, err := strconv.ParseInt(c.Param("id"), 10, 64)
	if err != nil || id <= 0 {
		abort(c, http.StatusNotFound, "not_found", "Not found.", nil)
		return
	}
	f, err := h.svc.Files.OpenCopy(c.Request.Context(), principal(c), id)
	if err != nil {
		h.writeError(c, err)
		return
	}
	defer f.Body.Close()
	c.Header("Content-Disposition", attachment(f.Name))
	c.Header("Content-Type", "application/octet-stream")
	if f.Size > 0 {
		c.Header("Content-Length", strconv.FormatInt(f.Size, 10))
	}
	c.Status(http.StatusOK)
	_, _ = io.Copy(c.Writer, f.Body)
}
