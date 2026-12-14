package public_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/dujiao-next/internal/config"
	"github.com/dujiao-next/internal/constants"
	"github.com/dujiao-next/internal/logger"
	"github.com/dujiao-next/internal/models"
	"github.com/dujiao-next/internal/provider"
	"github.com/dujiao-next/internal/repository"
	"github.com/dujiao-next/internal/router"
	"github.com/dujiao-next/internal/service"
	"github.com/gin-gonic/gin"
	"github.com/glebarez/sqlite"
	"github.com/shopspring/decimal"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	"gorm.io/gorm"
	gormlog "gorm.io/gorm/logger"
)

type guestOrderAPI struct {
	host     string
	t        *testing.T
	db       *gorm.DB
	app      http.Handler
	auth     *service.UserAuthService
	invoices *service.InvoiceService
}

func openGuestOrderAPI(t *testing.T) *guestOrderAPI {
	t.Helper()
	var sqlLog bytes.Buffer
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "api.sqlite")), &gorm.Config{Logger: gormlog.New(log.New(&sqlLog, "", 0), gormlog.Config{LogLevel: gormlog.Info, ParameterizedQueries: true})})
	require.NoError(t, err)
	pool, err := db.DB()
	require.NoError(t, err)
	t.Cleanup(func() { _ = pool.Close() })
	require.NoError(t, db.AutoMigrate(&models.User{}, &models.EmailVerifyCode{}, &models.Order{}, &models.OrderItem{}, &models.Fulfillment{}, &models.OrderInvoice{}, &models.Setting{}, &models.ResellerDomain{}, &models.ResellerProfile{}))
	core, observed := observer.New(zap.DebugLevel)
	prior := logger.L
	logger.L = zap.New(core)
	t.Cleanup(func() {
		logger.L = prior
		raw, err := json.Marshal(observed.All())
		require.NoError(t, err)
		require.NotContains(t, string(raw), guestAPILookup)
		require.NotContains(t, sqlLog.String(), guestAPILookup)
	})
	cfg := &config.Config{Server: config.ServerConfig{Mode: gin.TestMode}, UserJWT: config.JWTConfig{SecretKey: "local-route-test", ExpireHours: 1}, Reseller: config.ResellerConfig{Enabled: true, MainHosts: []string{"store.example.test"}}}
	users, codes := repository.NewUserRepository(db), repository.NewEmailVerifyCodeRepository(db)
	settings := service.NewSettingService(repository.NewSettingRepository(db))
	settings.InvalidateCallbackRoutesCache()
	t.Cleanup(settings.InvalidateCallbackRoutesCache)
	orders := service.NewOrderService(service.OrderServiceOptions{OrderRepo: repository.NewOrderRepository(db), UserRepo: users, EmailVerifyCodeRepo: codes})
	invoices := service.NewInvoiceService(db, nil)
	auth := service.NewUserAuthService(cfg, users, nil, codes, nil, nil, nil)
	app := router.SetupRouter(cfg, &provider.Container{Config: cfg, UserRepo: users, OrderService: orders, InvoiceService: invoices, SettingService: settings, ResellerDomainResolver: service.NewResellerDomainResolver(repository.NewResellerRepository(db), cfg.Reseller)})
	return &guestOrderAPI{host: "store.example.test", t: t, db: db, app: app, auth: auth, invoices: invoices}
}

const guestAPILookup = "private-synthetic-lookup-36"

func (a *guestOrderAPI) request(method, path, body, token string) *httptest.ResponseRecorder {
	a.t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Host = a.host
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	a.app.ServeHTTP(w, req)
	require.NotContains(a.t, w.Body.String(), guestAPILookup)
	return w
}

func (a *guestOrderAPI) business(method, path, body, token string, code int) json.RawMessage {
	a.t.Helper()
	w := a.request(method, path, body, token)
	require.Equal(a.t, http.StatusOK, w.Code)
	var res struct {
		Status *int            `json:"status_code"`
		Data   json.RawMessage `json:"data"`
	}
	require.NoError(a.t, json.Unmarshal(w.Body.Bytes(), &res))
	require.NotNil(a.t, res.Status)
	require.Equal(a.t, code, *res.Status, "%s %s: %s", method, path, w.Body.String())
	return res.Data
}

func (a *guestOrderAPI) order(no, email, password string, owner uint, parent, tenant *uint) *models.Order {
	a.t.Helper()
	now := time.Now().UTC()
	o := &models.Order{OrderNo: no, ParentID: parent, ResellerID: tenant, UserID: owner, GuestEmail: email, GuestPassword: password, Status: constants.OrderStatusPaid, PaidAt: &now, Currency: "CNY", TotalAmount: models.NewMoneyFromDecimal(decimal.NewFromInt(12))}
	require.NoError(a.t, a.db.Create(o).Error)
	return o
}

func TestGuestSyncBodyAndPrivacy(t *testing.T) {
	a := openGuestOrderAPI(t)
	user, token, _, err := a.auth.Register("reader@example.test", "Synthetic!Pass-1", "", true, false)
	require.NoError(t, err)
	// Even a signed but outdated email claim cannot select another mailbox.
	stale := *user
	stale.Email = "different@example.test"
	token, _, err = a.auth.GenerateUserJWT(&stale, 1)
	require.NoError(t, err)
	syncPath := "/api/v1/orders/sync-guest"
	baseline := a.request("POST", syncPath, "{}", token)
	want := `{"status_code":0,"msg":"success","data":{"email_verified":false,"placeholder_email":false,"linked_count":0}}`
	require.Equal(t, http.StatusOK, baseline.Code)
	require.JSONEq(t, want, baseline.Body.String())
	require.Equal(t, "private, no-store", baseline.Header().Get("Cache-Control"))
	target := a.order("FALLBACK", "  READER@example.test ", guestAPILookup, 0, nil, nil)
	a.order("ANOTHER", user.Email, "other-password", 0, nil, nil)
	a.order("OTHER-EMAIL", "different@example.test", guestAPILookup, 0, nil, nil)
	for _, tc := range []struct{ path, body string }{{syncPath, ""}, {syncPath, `{"order_password":"wrong"}`}, {syncPath, `{"email":"different@example.test"}`}, {syncPath + "?order_password=" + guestAPILookup, "{}"}, {syncPath, `{"order_password":"` + strings.Repeat("x", 201) + `"}`}} {
		w := a.request("POST", tc.path, tc.body, token)
		require.Equal(t, baseline.Code, w.Code)
		require.Equal(t, baseline.Body.String(), w.Body.String())
	}
	a.business("POST", syncPath, `{"order_password":"`+guestAPILookup+`"`, token, 400)
	a.business("POST", syncPath, `{"order_password":"`+guestAPILookup+`"}`+strings.Repeat(" ", 4096), token, 400)
	require.JSONEq(t, `{"email_verified":false,"placeholder_email":false,"linked_count":1}`, string(a.business("POST", syncPath, `{"email":"different@example.test","order_password":" `+guestAPILookup+` "}`, token, 0)))
	var claimed []uint
	require.NoError(t, a.db.Model(&models.Order{}).Where("user_id = ?", user.ID).Pluck("id", &claimed).Error)
	require.Equal(t, []uint{target.ID}, claimed)
	require.JSONEq(t, `{"email_verified":false,"placeholder_email":false,"linked_count":0}`, string(a.business("POST", syncPath, `{"order_password":"`+guestAPILookup+`"}`, token, 0)))
	a.business("POST", syncPath, "{}", "", 401)
}

func TestGuestLinkThroughOrderListAndInvoiceRoutes(t *testing.T) {
	a := openGuestOrderAPI(t)
	const email = "owner@example.test"
	now := time.Now().UTC()
	root := a.order("PURCHASE-HISTORY", " Owner@Example.Test ", guestAPILookup, 0, nil, nil)
	child := a.order("DELIVERY", email, guestAPILookup, 0, &root.ID, nil)
	item := models.OrderItem{OrderID: child.ID, FulfillmentType: "manual", TitleJSON: models.JSON{"en-US": "sample"}, InstructionsJSON: models.JSON{"en-US": "detail-only"}, PostPaymentInfoRequired: true}
	require.NoError(t, a.db.Create(&item).Error)
	require.NoError(t, a.db.Create(&models.Fulfillment{OrderID: child.ID, Type: "manual", Status: "delivered", Payload: "test-delivery"}).Error)
	require.NoError(t, a.db.Create(&models.EmailVerifyCode{Email: email, Purpose: constants.VerifyPurposeRegister, Code: "561492", SentAt: now, ExpiresAt: now.Add(time.Hour)}).Error)
	user, token, _, err := a.auth.Register(email, "Synthetic!Pass123", "561492", true, true)
	require.NoError(t, err)
	other, otherToken, _, err := a.auth.Register("elsewhere@example.test", "Synthetic!Pass123", "", true, false)
	require.NoError(t, err)
	require.NotEqual(t, user.ID, other.ID)
	member := a.order("PURCHASE-MEMBER", "", "", user.ID, nil, nil)
	base := "/api/v1/orders"
	guest := "/api/v1/guest/orders"
	creds := "?" + url.Values{"email": {"  OwNeR@example.test "}, "order_password": {guestAPILookup}}.Encode()
	// A production list read is the first authenticated order access, without a prior sync POST.
	page := a.request("GET", base+"?order_no=PURCHASE-&page=2&page_size=1", "", token)
	var list struct {
		Status     int                          `json:"status_code"`
		Data       []map[string]json.RawMessage `json:"data"`
		Pagination struct {
			Total int `json:"total"`
		} `json:"pagination"`
	}
	require.NoError(t, json.Unmarshal(page.Body.Bytes(), &list))
	require.Zero(t, list.Status)
	require.Equal(t, 2, list.Pagination.Total)
	require.Len(t, list.Data, 1)
	require.Equal(t, `"PURCHASE-HISTORY"`, string(list.Data[0]["order_no"]))
	var paid time.Time
	require.NoError(t, json.Unmarshal(list.Data[0]["paid_at"], &paid))
	require.False(t, paid.IsZero())
	require.Equal(t, `"0.00"`, string(list.Data[0]["refunded_amount"]))
	require.NotContains(t, page.Body.String(), `"instructions"`)
	require.NotContains(t, page.Body.String(), `"user_id"`)
	require.JSONEq(t, `{"total":2,"by_status":{"paid":2}}`, string(a.business("GET", base+"/stats?order_no=PURCHASE-", "", token, 0)))
	require.Contains(t, string(a.business("GET", base+"/"+root.OrderNo, "", token, 0)), child.OrderNo)
	require.Equal(t, "test-delivery", a.request("GET", base+"/"+child.OrderNo+"/fulfillment/download", "", token).Body.String())
	require.Contains(t, string(a.business("GET", guest+creds, "", "", 0)), root.OrderNo)
	a.business("GET", guest+"/"+root.OrderNo+creds, "", "", 0)
	a.business("GET", guest+"/"+member.OrderNo+creds, "", "", 404)
	require.Equal(t, "test-delivery", a.request("GET", guest+"/"+child.OrderNo+"/fulfillment/download"+creds, "", "").Body.String())
	infoPath := fmt.Sprintf("/%s/items/%d/post-payment-info", root.OrderNo, item.ID)
	guestBody := `{"email":"owner@example.test","order_password":"` + guestAPILookup + `","current_plan":"free","contact_email":"buyer@example.test","order_note":"sample"}`
	a.business("PUT", guest+infoPath, guestBody, "", 0)
	a.business("PUT", base+infoPath, `{"current_plan":"plus","contact_email":"buyer@example.test"}`, token, 0)
	in := `{"email":"invoice@example.test","kind":"personal","title":"测试购买人"}`
	for _, order := range []*models.Order{root, member} {
		path := base + "/" + order.OrderNo + "/invoice"
		require.JSONEq(t, "null", string(a.business("GET", path, "", token, 0)))
		a.business("POST", path, in, token, 0)
		invoice, err := a.invoices.ForOrder(order.ID)
		require.NoError(t, err)
		require.NotNil(t, invoice)
		require.Equal(t, user.ID, invoice.UserID)
		require.Equal(t, "pending", invoice.Status)
		pdf := []byte("%PDF-1.4\nsample invoice\n%%EOF\n")
		require.NoError(t, a.invoices.Upload(invoice.ID, 1, pdf))
		a.business("GET", path+"/download", "", token, 404)
		require.NoError(t, a.invoices.Review(invoice.ID, 1, true, ""))
		require.Equal(t, pdf, a.request("GET", path+"/download", "", token).Body.Bytes())
		a.business("GET", path+"/download", "", otherToken, 404)
		a.business("GET", path, "", "", 401)
		a.business("POST", path, in, "", 401)
		a.business("GET", path+"/download", "", "", 401)
	}
	// Future payments also appear on an already signed-in session, including direct invoice entry.
	future := a.order("LATER", email, "new-lookup", 0, nil, nil)
	a.business("POST", base+"/"+future.OrderNo+"/invoice", in, token, 0)
	for _, split := range []bool{false, true} {
		o := a.order(fmt.Sprintf("REFUND-%t", split), email, guestAPILookup, 0, nil, nil)
		line := o
		if split {
			line = a.order("REFUND-CHILD", email, guestAPILookup, 0, &o.ID, nil)
		}
		require.NoError(t, a.db.Model(line).Update("refunded_amount", 1).Error)
		a.business("POST", base+"/"+o.OrderNo+"/invoice", in, token, 400)
	}
	reseller := uint(88)
	siteOrder := a.order("OTHER-SITE", email, guestAPILookup, 0, nil, &reseller)
	a.business("GET", base+"/"+siteOrder.OrderNo+"/invoice", "", token, 404)
	a.business("GET", guest+"/"+siteOrder.OrderNo+creds, "", "", 404)
	profile := &models.ResellerProfile{ID: reseller, UserID: other.ID, Status: models.ResellerProfileStatusActive}
	require.NoError(t, a.db.Create(profile).Error)
	a.host = "reseller.example.test"
	require.NoError(t, a.db.Create(&models.ResellerDomain{ResellerID: reseller, Domain: a.host, Status: models.ResellerDomainStatusActive, VerificationStatus: models.ResellerDomainVerificationVerified}).Error)
	a.business("POST", base+"/"+siteOrder.OrderNo+"/invoice", in, token, 0)
	a.business("GET", base+"/"+root.OrderNo+"/invoice", "", token, 404)
	a.host = "store.example.test"
	a.business("GET", base+"/"+siteOrder.OrderNo+"/invoice", "", token, 404)
}

func TestGuestSyncFailurePreservesMemberReadsAndRetries(t *testing.T) {
	a := openGuestOrderAPI(t)
	user, token, _, err := a.auth.Register("retry@example.test", "Synthetic!Pass123", "", true, false)
	require.NoError(t, err)
	now := time.Now().UTC()
	require.NoError(t, a.db.Create(&models.EmailVerifyCode{Email: user.Email, UserID: &user.ID, Purpose: constants.VerifyPurposeReset, VerifiedAt: &now}).Error)
	a.order("PRIOR-MEMBER", "", "", user.ID, nil, nil)
	a.order("GUEST-RETRY", user.Email, guestAPILookup, 0, nil, nil)
	require.NoError(t, a.db.Exec("CREATE TRIGGER fail_sync BEFORE UPDATE OF user_id ON orders BEGIN SELECT RAISE(ABORT,'synthetic failure'); END").Error)
	a.business("POST", "/api/v1/orders/sync-guest", "{}", token, 500)
	got := a.business("GET", "/api/v1/orders", "", token, 0)
	require.Contains(t, string(got), "PRIOR-MEMBER")
	require.NotContains(t, string(got), "GUEST-RETRY")
	require.NoError(t, a.db.Exec("DROP TRIGGER fail_sync").Error)
	require.JSONEq(t, `{"email_verified":true,"placeholder_email":false,"linked_count":1}`, string(a.business("POST", "/api/v1/orders/sync-guest", "{}", token, 0)))
}
