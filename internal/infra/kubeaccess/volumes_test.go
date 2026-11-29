package kubeaccess

import (
	"context"
	"slices"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	clienttesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"

	"tiphys/internal/application"
	"tiphys/internal/domain"
)

func pvc(name, phase, requested, capacity string) *corev1.PersistentVolumeClaim {
	c := &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: testNS},
		Spec: corev1.PersistentVolumeClaimSpec{
			AccessModes:      []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
			StorageClassName: ptr.To("ssd"),
			Resources:        corev1.VolumeResourceRequirements{Requests: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse(requested)}},
		},
		Status: corev1.PersistentVolumeClaimStatus{Phase: corev1.PersistentVolumeClaimPhase(phase)},
	}
	if capacity != "" {
		c.Status.Capacity = corev1.ResourceList{corev1.ResourceStorage: resource.MustParse(capacity)}
	}
	return c
}

func claimVolume(name, claim string) corev1.Volume {
	return corev1.Volume{Name: name, VolumeSource: corev1.VolumeSource{PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: claim}}}
}

func withVolumes(p *corev1.Pod, vols ...corev1.Volume) *corev1.Pod {
	p.Spec.Volumes = vols
	for _, v := range vols {
		p.Spec.Containers[0].VolumeMounts = append(p.Spec.Containers[0].VolumeMounts, corev1.VolumeMount{Name: v.Name, MountPath: "/" + v.Name})
	}
	return p
}

func TestListVolumeClaimsStatefulSet(t *testing.T) {
	sts := &appsv1.StatefulSet{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: testNS},
		Spec: appsv1.StatefulSetSpec{
			Replicas:             ptr.To(int32(2)),
			VolumeClaimTemplates: []corev1.PersistentVolumeClaim{{ObjectMeta: metav1.ObjectMeta{Name: "data"}}},
		},
	}
	owned := ctrl("apps/v1", "StatefulSet", "db")
	scratch := corev1.Volume{Name: "scratch", VolumeSource: corev1.VolumeSource{Ephemeral: &corev1.EphemeralVolumeSource{}}}
	resizing := pvc("data-db-1", "Bound", "30Gi", "20Gi")
	r := newRig(t, sts,
		withVolumes(pod("db-0", owned), claimVolume("data", "data-db-0"), scratch),
		withVolumes(pod("db-1", owned), claimVolume("data", "data-db-1")),
		withVolumes(pod("other-0", ctrl("apps/v1", "StatefulSet", "other")), claimVolume("data", "data-other-0")),
		pvc("data-db-0", "Bound", "20Gi", "20Gi"), resizing,
		pvc("data-db-2", "Bound", "20Gi", "20Gi"),  // left by a scale-down
		pvc("data-db-10", "Bound", "20Gi", "20Gi"), // sorted after 2
		pvc("db-0-scratch", "Bound", "1Gi", "1Gi"),
		pvc("data-other-0", "Bound", "1Gi", "1Gi"), // another StatefulSet's
		pvc("data-db-x", "Bound", "1Gi", "1Gi"),    // not an ordinal
		pvc("data-db-01", "Bound", "1Gi", "1Gi"),   // not as Kubernetes names them
	)
	got, err := r.ListVolumeClaims(context.Background(), actor, target(domain.KindStatefulSet, "db"))
	if err != nil {
		t.Fatal(err)
	}
	want := []struct {
		name, pod string
		resizing  bool
	}{
		{"data-db-0", "db-0", false},
		{"data-db-1", "db-1", true},
		{"data-db-2", "", false},
		{"data-db-10", "", false},
		{"db-0-scratch", "db-0", false},
	}
	if len(got) != len(want) {
		t.Fatalf("got %d claims: %+v", len(got), got)
	}
	for i, w := range want {
		g := got[i]
		pod := ""
		if len(g.MountedBy) == 1 {
			pod = g.MountedBy[0].Pod
		}
		if g.Name != w.name || pod != w.pod || g.Resizing != w.resizing || len(g.MountedBy) > 1 {
			t.Errorf("claim %d = %+v, want %s on %q (resizing %v)", i, g, w.name, w.pod, w.resizing)
		}
	}
	if g := got[1]; g.Phase != "Bound" || g.Requested != "30Gi" || g.Capacity != "20Gi" || g.StorageClass != "ssd" ||
		g.VolumeMode != "Filesystem" || len(g.AccessModes) != 1 || g.AccessModes[0] != "ReadWriteOnce" {
		t.Errorf("details: %+v", g)
	}

	// The workload reports that it uses claims; its pods list their volumes.
	info, err := r.GetWorkload(context.Background(), actor, target(domain.KindStatefulSet, "db"))
	if err != nil || !info.UsesVolumeClaims {
		t.Fatalf("workload: %+v %v", info, err)
	}
	pods, err := r.ListPods(context.Background(), actor, target(domain.KindStatefulSet, "db"))
	if err != nil || len(pods) != 2 || len(pods[0].Volumes) != 2 || pods[0].Volumes[1] != (application.PodVolume{Name: "scratch", Claim: "db-0-scratch"}) {
		t.Fatalf("pods: %+v %v", pods, err)
	}
}

func TestListVolumeClaimsDeployment(t *testing.T) {
	d := deployment("api")
	d.Spec.Template.Spec.Volumes = []corev1.Volume{claimVolume("shared", "shared"), claimVolume("gone", "gone")}
	rs := replicaSet("api-1", ctrl("apps/v1", "Deployment", "api"))
	p := withVolumes(pod("api-1-x", ctrl("apps/v1", "ReplicaSet", "api-1")), claimVolume("shared", "shared"), claimVolume("gone", "gone"))
	p.Spec.Containers[0].VolumeMounts[0].ReadOnly = true
	plain := deployment("plain")
	r := newRig(t, d, rs, p, plain, pvc("shared", "Pending", "5Gi", ""), pvc("unrelated", "Bound", "1Gi", "1Gi"))

	got, err := r.ListVolumeClaims(context.Background(), actor, target(domain.KindDeployment, "api"))
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 {
		t.Fatalf("claims: %+v", got)
	}
	// A name with no PVC is reported, since the pod waits for it.
	if g := got[0]; g.Name != "gone" || g.Phase != "Missing" || len(g.MountedBy) != 1 || g.MountedBy[0].ReadOnly {
		t.Errorf("missing claim: %+v", g)
	}
	if g := got[1]; g.Name != "shared" || g.Phase != "Pending" || g.Capacity != "" || g.Resizing ||
		len(g.MountedBy) != 1 || g.MountedBy[0] != (application.VolumeMount{Pod: "api-1-x", Volume: "shared", ReadOnly: true}) {
		t.Errorf("pending claim: %+v", g)
	}
	if info, err := r.GetWorkload(context.Background(), actor, target(domain.KindDeployment, "plain")); err != nil || info.UsesVolumeClaims {
		t.Fatalf("plain deployment: %+v %v", info, err)
	}
	if got, err := r.ListVolumeClaims(context.Background(), actor, target(domain.KindDeployment, "plain")); err != nil || len(got) != 0 {
		t.Fatalf("plain deployment claims: %+v %v", got, err)
	}
}

func TestListVolumeClaimsWithoutTheChartRule(t *testing.T) {
	r := newRig(t, deployment("api"))
	r.kube.PrependReactor("list", "persistentvolumeclaims", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "persistentvolumeclaims"}, "", nil)
	})
	_, err := r.ListVolumeClaims(context.Background(), actor, target(domain.KindDeployment, "api"))
	wantErr(t, err, application.ErrVolumesUnavailable)
	if _, err := r.ListVolumeClaims(context.Background(), actor, application.KubeWorkloadTarget{Cluster: "c1", Namespace: "kube-system",
		Workload: domain.WorkloadRef{Kind: domain.KindDeployment, Name: "api"}}); err == nil {
		t.Fatal("protected namespace read")
	}
}

func TestNamespaceVolumes(t *testing.T) {
	sts := &appsv1.StatefulSet{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: testNS},
		Spec:       appsv1.StatefulSetSpec{VolumeClaimTemplates: []corev1.PersistentVolumeClaim{{ObjectMeta: metav1.ObjectMeta{Name: "data"}}}},
	}
	rs := replicaSet("api-1", ctrl("apps/v1", "Deployment", "api"))
	cnpg := ctrl("postgresql.cnpg.io/v1", "Cluster", "pg")
	r := newRig(t, sts, rs,
		withVolumes(pod("db-0", ctrl("apps/v1", "StatefulSet", "db")), claimVolume("data", "data-db-0")),
		withVolumes(pod("api-1-a", ctrl("apps/v1", "ReplicaSet", "api-1")), claimVolume("shared", "shared")),
		withVolumes(pod("api-1-b", ctrl("apps/v1", "ReplicaSet", "api-1")), claimVolume("shared", "shared"), claimVolume("gone", "gone")),
		withVolumes(pod("pg-1", cnpg), claimVolume("pgdata", "pg-1")),
		withVolumes(pod("bare", nil), claimVolume("tmp", "shared")),
		pod("plain", ctrl("apps/v1", "ReplicaSet", "api-1")),
		pvc("data-db-0", "Bound", "20Gi", "20Gi"), pvc("data-db-1", "Bound", "20Gi", "20Gi"),
		pvc("shared", "Bound", "5Gi", "5Gi"), pvc("pg-1", "Bound", "1Gi", "1Gi"), pvc("leftover", "Bound", "1Gi", "1Gi"),
	)
	got, err := r.NamespaceVolumes(context.Background(), actor, "c1", testNS)
	if err != nil {
		t.Fatal(err)
	}
	type owner struct{ key, pods string }
	describe := func(c application.NamespaceClaim) []owner {
		var out []owner
		for _, o := range c.Owners {
			k := "pod"
			switch {
			case o.Workload != nil:
				k = string(o.Workload.Kind) + "/" + o.Workload.Name
			case o.Other != nil:
				k = o.Other.Group + "/" + o.Other.Kind + "/" + o.Other.Name
			}
			out = append(out, owner{k, strings.Join(o.Pods, ",")})
		}
		return out
	}
	want := map[string][]owner{
		"data-db-0": {{"StatefulSet/db", "db-0"}},
		"data-db-1": {{"StatefulSet/db", ""}}, // left by a scale-down
		"gone":      {{"Deployment/api", "api-1-b"}},
		"leftover":  nil,
		"pg-1":      {{"postgresql.cnpg.io/Cluster/pg", "pg-1"}},
		"shared":    {{"Deployment/api", "api-1-a,api-1-b"}, {"pod", "bare"}},
	}
	names := []string{"data-db-0", "data-db-1", "gone", "leftover", "pg-1", "shared"}
	if len(got) != len(names) {
		t.Fatalf("got %d claims: %+v", len(got), got)
	}
	for i, n := range names {
		if got[i].Name != n || !slices.Equal(describe(got[i]), want[n]) {
			t.Errorf("claim %d = %s %+v, want %s %+v", i, got[i].Name, describe(got[i]), n, want[n])
		}
	}
	if g := got[2]; g.Phase != "Missing" || len(g.MountedBy) != 1 {
		t.Errorf("missing claim: %+v", g)
	}
	if g := got[5]; len(g.MountedBy) != 3 || g.Requested != "5Gi" {
		t.Errorf("shared claim: %+v", g)
	}

	r.kube.PrependReactor("list", "persistentvolumeclaims", func(clienttesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "persistentvolumeclaims"}, "", nil)
	})
	_, err = r.NamespaceVolumes(context.Background(), actor, "c1", testNS)
	wantErr(t, err, application.ErrVolumesUnavailable)
}
