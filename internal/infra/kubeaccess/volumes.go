package kubeaccess

import (
	"context"
	"slices"
	"sort"
	"strconv"
	"strings"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"

	"tiphys/internal/application"
	"tiphys/internal/domain"
)

// claimSources is how a workload's pods get PVCs.
type claimSources struct {
	claims    []string // persistentVolumeClaim volumes of the pod template
	ephemeral bool     // generic ephemeral volumes: each pod's PVC is <pod>-<volume>
	templates []string // StatefulSet volumeClaimTemplates: <template>-<statefulset>-<ordinal>
}

func (s claimSources) any() bool { return len(s.claims) > 0 || s.ephemeral || len(s.templates) > 0 }

func templateClaims(spec *corev1.PodSpec) claimSources {
	var s claimSources
	if spec == nil {
		return s
	}
	for _, v := range spec.Volumes {
		switch {
		case v.PersistentVolumeClaim != nil:
			s.claims = append(s.claims, v.PersistentVolumeClaim.ClaimName)
		case v.Ephemeral != nil:
			s.ephemeral = true
		}
	}
	return s
}

// rolloutPodSpec is a Rollout's pod template; nil for one that references a
// Deployment's template (workloadRef) or cannot be read.
func rolloutPodSpec(o *unstructured.Unstructured) *corev1.PodSpec {
	m, ok, _ := unstructured.NestedMap(o.Object, "spec", "template", "spec")
	if !ok {
		return nil
	}
	var spec corev1.PodSpec
	if err := runtime.DefaultUnstructuredConverter.FromUnstructured(m, &spec); err != nil {
		return nil
	}
	return &spec
}

// ListVolumeClaims lists the PVCs the workload's pods use: those its pod
// template or its pods name, its pods' generic ephemeral volumes and, for a
// StatefulSet, every claim of its claim templates, also those left by a
// scale-down. The namespace's PVCs are listed and matched by name here.
func (a *Access) ListVolumeClaims(ctx context.Context, actor application.KubeActor, w application.KubeWorkloadTarget) ([]application.VolumeClaimInfo, error) {
	c, err := a.openWorkload(actor, w)
	if err != nil {
		return nil, err
	}
	ctx, cancel := callCtx(ctx)
	defer cancel()
	_, src, err := a.getWorkloadClaims(ctx, c, w)
	if err != nil {
		return nil, err
	}
	pods, err := a.ownedPods(ctx, c, w)
	if err != nil {
		return nil, err
	}
	pvcs, err := c.kube.CoreV1().PersistentVolumeClaims(w.Namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		wrapped := a.fail("list persistentvolumeclaims", w.Cluster, err)
		if apierrors.IsForbidden(err) {
			return nil, application.ErrVolumesUnavailable // the cluster's chart predates PVC access
		}
		return nil, wrapped
	}
	return matchClaims(w.Workload, src, pods, pvcs.Items), nil
}

// matchClaims picks the workload's PVCs from the namespace's. A PVC the
// template or a pod names that does not exist is reported as Missing.
func matchClaims(ref domain.WorkloadRef, src claimSources, pods []corev1.Pod, pvcs []corev1.PersistentVolumeClaim) []application.VolumeClaimInfo {
	wanted := map[string]bool{}
	for _, n := range src.claims {
		wanted[n] = true
	}
	mounts := map[string][]application.VolumeMount{}
	for i := range pods {
		for _, v := range podVolumes(&pods[i]) {
			wanted[v.Claim] = true
			mounts[v.Claim] = append(mounts[v.Claim], application.VolumeMount{Pod: pods[i].Name, Volume: v.Name, ReadOnly: v.ReadOnly})
		}
	}
	out := []application.VolumeClaimInfo{}
	found := map[string]bool{}
	for i := range pvcs {
		p := &pvcs[i]
		if wanted[p.Name] || fromTemplates(p.Name, ref.Name, src.templates) {
			out = append(out, claimInfo(p, mounts[p.Name]))
			found[p.Name] = true
		}
	}
	for name := range wanted {
		if !found[name] {
			out = append(out, application.VolumeClaimInfo{Name: name, Phase: "Missing", MountedBy: mounts[name]})
		}
	}
	sort.Slice(out, func(i, j int) bool { return naturalLess(out[i].Name, out[j].Name) })
	return out
}

// fromTemplates: the claim is <template>-<statefulset>-<ordinal> of one of
// the StatefulSet's claim templates.
func fromTemplates(claim, statefulSet string, templates []string) bool {
	for _, t := range templates {
		if rest, ok := strings.CutPrefix(claim, t+"-"+statefulSet+"-"); ok && isOrdinal(rest) {
			return true
		}
	}
	return false
}

// NamespaceVolumes lists the namespace's PVCs with what they belong to: the
// workloads (or other pods' controllers) whose pods mount them and the
// StatefulSets whose claim templates made them. Pods are resolved to their
// workloads in memory, like ListOtherPods.
func (a *Access) NamespaceVolumes(ctx context.Context, actor application.KubeActor, cluster, namespace string) ([]application.NamespaceClaim, error) {
	c, err := a.open(actor, cluster, namespace)
	if err != nil {
		return nil, err
	}
	ctx, cancel := callCtx(ctx)
	defer cancel()
	pvcs, err := c.kube.CoreV1().PersistentVolumeClaims(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		wrapped := a.fail("list persistentvolumeclaims", cluster, err)
		if apierrors.IsForbidden(err) {
			return nil, application.ErrVolumesUnavailable
		}
		return nil, wrapped
	}
	pods, err := c.kube.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, a.fail("list pods", cluster, err)
	}
	lookup, err := a.namespaceControllers(ctx, c, cluster, namespace)
	if err != nil {
		return nil, err
	}
	stss, err := c.kube.AppsV1().StatefulSets(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, a.fail("list statefulsets", cluster, err)
	}
	return namespaceClaims(pvcs.Items, pods.Items, lookup, stss.Items), nil
}

func namespaceClaims(pvcs []corev1.PersistentVolumeClaim, pods []corev1.Pod, controllerOf controllerOfFunc, stss []appsv1.StatefulSet) []application.NamespaceClaim {
	mounts := map[string][]application.VolumeMount{}
	owners := map[string][]application.ClaimOwner{}
	keys := map[string]map[string]int{} // claim -> owner key -> index in owners
	own := func(claim, key string, o application.ClaimOwner, pod string) {
		if keys[claim] == nil {
			keys[claim] = map[string]int{}
		}
		i, ok := keys[claim][key]
		if !ok {
			i = len(owners[claim])
			keys[claim][key] = i
			owners[claim] = append(owners[claim], o)
		}
		if pod != "" && !slices.Contains(owners[claim][i].Pods, pod) {
			owners[claim][i].Pods = append(owners[claim][i].Pods, pod)
		}
	}
	for i := range pods {
		p := &pods[i]
		vols := podVolumes(p)
		if len(vols) == 0 {
			continue
		}
		var o application.ClaimOwner
		var key string
		if ref, ok, _ := workloadOf(p, controllerOf); ok {
			o.Workload, key = &ref, "w/"+string(ref.Kind)+"/"+ref.Name
		} else if po := podOwnerOf(p); po != nil {
			o.Other, key = po, "o/"+po.Group+"/"+po.Kind+"/"+po.Name
		} else {
			key = "p/" + p.Name
		}
		for _, v := range vols {
			mounts[v.Claim] = append(mounts[v.Claim], application.VolumeMount{Pod: p.Name, Volume: v.Name, ReadOnly: v.ReadOnly})
			own(v.Claim, key, o, p.Name)
		}
	}
	// A StatefulSet's claims, also those no pod mounts after a scale-down.
	for j := range stss {
		templates := statefulSetClaims(&stss[j]).templates
		ref := domain.WorkloadRef{Kind: domain.KindStatefulSet, Name: stss[j].Name}
		for i := range pvcs {
			if fromTemplates(pvcs[i].Name, ref.Name, templates) {
				own(pvcs[i].Name, "w/"+string(ref.Kind)+"/"+ref.Name, application.ClaimOwner{Workload: &ref}, "")
			}
		}
	}
	out := []application.NamespaceClaim{}
	found := map[string]bool{}
	for i := range pvcs {
		p := &pvcs[i]
		found[p.Name] = true
		out = append(out, application.NamespaceClaim{VolumeClaimInfo: claimInfo(p, mounts[p.Name]), Owners: owners[p.Name]})
	}
	for name := range mounts {
		if !found[name] {
			out = append(out, application.NamespaceClaim{VolumeClaimInfo: application.VolumeClaimInfo{Name: name, Phase: "Missing", MountedBy: mounts[name]}, Owners: owners[name]})
		}
	}
	sort.Slice(out, func(i, j int) bool { return naturalLess(out[i].Name, out[j].Name) })
	return out
}

func isOrdinal(s string) bool {
	_, err := strconv.ParseUint(s, 10, 32)
	return err == nil && (s == "0" || s[0] != '0')
}

// naturalLess orders names by their text and then their trailing number, so
// data-db-2 comes before data-db-10.
func naturalLess(a, b string) bool {
	split := func(s string) (string, int, bool) {
		i := strings.LastIndexFunc(s, func(r rune) bool { return r < '0' || r > '9' }) + 1
		n, err := strconv.Atoi(s[i:])
		return s[:i], n, err == nil
	}
	pa, na, oka := split(a)
	pb, nb, okb := split(b)
	if oka && okb && pa == pb {
		return na < nb
	}
	return a < b
}

// podVolumes are the pod's PVC-backed volumes. A volume counts as read-only
// when its claim is mounted read-only or every container mounts it so.
func podVolumes(p *corev1.Pod) []application.PodVolume {
	var out []application.PodVolume
	for _, v := range p.Spec.Volumes {
		var claim string
		readOnly := false
		switch {
		case v.PersistentVolumeClaim != nil:
			claim, readOnly = v.PersistentVolumeClaim.ClaimName, v.PersistentVolumeClaim.ReadOnly
		case v.Ephemeral != nil:
			claim = p.Name + "-" + v.Name
		default:
			continue
		}
		if !readOnly {
			mounted, allRO := false, true
			for _, c := range append(append([]corev1.Container{}, p.Spec.InitContainers...), p.Spec.Containers...) {
				for _, m := range c.VolumeMounts {
					if m.Name == v.Name {
						mounted = true
						allRO = allRO && m.ReadOnly
					}
				}
			}
			readOnly = mounted && allRO
		}
		out = append(out, application.PodVolume{Name: v.Name, Claim: claim, ReadOnly: readOnly})
	}
	return out
}

func claimInfo(p *corev1.PersistentVolumeClaim, mounts []application.VolumeMount) application.VolumeClaimInfo {
	info := application.VolumeClaimInfo{
		Name: p.Name, Phase: string(p.Status.Phase), MountedBy: mounts, CreatedAt: p.CreationTimestamp.Time,
		VolumeMode: string(corev1.PersistentVolumeFilesystem),
	}
	if p.DeletionTimestamp != nil {
		info.Phase = "Terminating"
	}
	modes := p.Status.AccessModes
	if len(modes) == 0 {
		modes = p.Spec.AccessModes
	}
	for _, m := range modes {
		info.AccessModes = append(info.AccessModes, string(m))
	}
	if p.Spec.StorageClassName != nil {
		info.StorageClass = *p.Spec.StorageClassName
	}
	if p.Spec.VolumeMode != nil {
		info.VolumeMode = string(*p.Spec.VolumeMode)
	}
	req, hasReq := p.Spec.Resources.Requests[corev1.ResourceStorage]
	if hasReq {
		info.Requested = req.String()
	}
	capacity, hasCap := p.Status.Capacity[corev1.ResourceStorage]
	if hasCap {
		info.Capacity = capacity.String()
	}
	// A bound claim asking for more than it has is being resized.
	info.Resizing = hasReq && hasCap && p.Status.Phase == corev1.ClaimBound && req.Cmp(capacity) > 0
	for _, c := range p.Status.Conditions {
		if (c.Type == corev1.PersistentVolumeClaimResizing || c.Type == corev1.PersistentVolumeClaimFileSystemResizePending) && c.Status == corev1.ConditionTrue {
			info.Resizing = true
		}
	}
	return info
}
