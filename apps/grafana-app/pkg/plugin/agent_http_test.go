package plugin

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
)

type previewSender struct{ response *backend.CallResourceResponse }

func (s *previewSender) Send(r *backend.CallResourceResponse) error { s.response = r; return nil }

func configEnvironment(t *testing.T) {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "assertion.pem")
	if err := os.WriteFile(file, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0600); err != nil {
		t.Fatal(err)
	}
	for k, v := range map[string]string{
		"IDENTITY_MODE": "grafana13-id-token", "ACCEPT_EXPERIMENTAL_IDENTITY": "true",
		"MANAGEMENT_URL": "http://management:3000", "ALLOW_PRIVATE_HTTP": "true",
		"GRAFANA_ISSUER": "https://grafana.example/", "GRAFANA_JWKS_URL": "https://grafana.example/api/signing-keys/keys",
		"GRAFANA_ORG_ID": "1", "GRAFANA_NAMESPACE": "default", "GRAFANA_AUTH_METHODS": "password",
		"ASSERTION_ISSUER": "test-ui", "ASSERTION_AUDIENCE": "test-management", "ASSERTION_KEY_ID": "test-key",
		"ASSERTION_CONTEXT": "test-instance", "ASSERTION_KEY_FILE": file,
	} {
		t.Setenv("INFRAPULSE_"+k, v)
	}
}

func TestConfigLoadsValidManagementAndRejectsUnsafeManagementURL(t *testing.T) {
	configEnvironment(t)
	cfg, err := loadConfig()
	if err != nil {
		t.Fatalf("valid private HTTP management config rejected: %v", err)
	}
	if cfg.ManagementURL.String() != "http://management:3000" {
		t.Fatalf("unexpected management URL: %s", cfg.ManagementURL.String())
	}
	for _, unsafe := range []string{
		"http://public.example.com",
		"http://8.8.8.8",
		"http://management:3000/path",
		"http://user:pass@management:3000",
	} {
		t.Setenv("INFRAPULSE_MANAGEMENT_URL", unsafe)
		if _, err := loadConfig(); err == nil {
			t.Fatalf("unsafe management URL accepted: %s", unsafe)
		}
	}
}

func TestArchivalPreviewProvisioningFailsClosed(t *testing.T) {
	app, _ := assertionApp(t)
	sender := &previewSender{}
	const key = "33333333-3333-4333-8333-333333333333.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	body := []byte(`{"api_key":"` + key + `"}`)
	if err := app.previewProvisioning(context.Background(), Identity{Subject: "user:42", Role: "Admin"}, body, sender); err != nil {
		t.Fatal(err)
	}
	if sender.response == nil || sender.response.Status != 400 {
		t.Fatalf("expected 400 unsupported_resource, got %#v", sender.response)
	}
	if strings.Contains(string(sender.response.Body), key) {
		t.Fatal("credential leaked in archival response")
	}
}

func TestHardenedClientSupportsAiopsProxyTimeout(t *testing.T) {
	client, err := hardenedClient("")
	if err != nil {
		t.Fatalf("hardenedClient failed: %v", err)
	}
	if client.Timeout < 30*time.Second {
		t.Fatalf("client timeout %s is too short for AIOps chat proxy", client.Timeout)
	}
}
