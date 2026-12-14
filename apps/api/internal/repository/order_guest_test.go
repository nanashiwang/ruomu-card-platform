package repository

import (
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/dujiao-next/internal/constants"
	"github.com/dujiao-next/internal/models"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func guestClaimDB(t *testing.T) (*gorm.DB, *GormOrderRepository, *models.User) {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "claim.db")+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)"), &gorm.Config{})
	require.NoError(t, err)
	pool, err := db.DB()
	require.NoError(t, err)
	t.Cleanup(func() { _ = pool.Close() })
	require.NoError(t, db.AutoMigrate(&models.User{}, &models.EmailVerifyCode{}, &models.Order{}, &models.OrderItem{}, &models.Fulfillment{}))
	now := time.Now().UTC()
	user := &models.User{Email: "buyer@example.test", Status: constants.UserStatusActive, EmailVerifiedAt: &now}
	require.NoError(t, db.Create(user).Error)
	return db, NewOrderRepository(db), user
}

func addGuestOrder(t *testing.T, db *gorm.DB, orderNo string, parent, reseller *uint, userID uint, email, password, status string) *models.Order {
	t.Helper()
	now := time.Now().UTC()
	order := &models.Order{OrderNo: orderNo, ParentID: parent, ResellerID: reseller, UserID: userID, GuestEmail: email, GuestPassword: password, Status: status, Currency: "CNY", PaidAt: &now}
	require.NoError(t, db.Create(order).Error)
	return order
}

func TestPaidGuestClaimTransaction(t *testing.T) {
	db, repo, user := guestClaimDB(t)
	main := ResellerOrderScope{}
	const password = "synthetic-lookup"
	newOrder := func(no string, parent *uint) *models.Order {
		return addGuestOrder(t, db, no, parent, nil, 0, " Buyer@Example.TEST ", password, "paid")
	}
	parent := newOrder("parent", nil)
	child := newOrder("child", &parent.ID)
	claim := func() (int64, error) {
		return repo.ClaimPaidGuestOrdersByEmailScoped(user.ID, user.Email, " "+password+" ", true, main)
	}
	// Simulate a failed child write on the disposable DB. Parent and siblings must roll back together.
	require.NoError(t, db.Exec("CREATE TRIGGER fail_claim BEFORE UPDATE OF user_id ON orders WHEN OLD.parent_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected failure'); END").Error)
	n, err := claim()
	require.Error(t, err)
	require.Zero(t, n)
	var linked int64
	require.NoError(t, db.Model(&models.Order{}).Where("user_id <> 0").Count(&linked).Error)
	require.Zero(t, linked)
	require.NoError(t, db.Exec("DROP TRIGGER fail_claim").Error)

	const workers = 12
	start := make(chan struct{})
	var wg sync.WaitGroup
	results := make([]int64, workers)
	errs := make([]error, workers)
	for i := range workers {
		wg.Add(1)
		go func() { defer wg.Done(); <-start; results[i], errs[i] = claim() }()
	}
	close(start)
	wg.Wait()
	var total int64
	for i := range workers {
		require.NoError(t, errs[i])
		total += results[i]
	}
	require.EqualValues(t, 1, total)
	for _, id := range []uint{parent.ID, child.ID} {
		var order models.Order
		require.NoError(t, db.First(&order, id).Error)
		require.Equal(t, user.ID, order.UserID)
		require.Equal(t, password, order.GuestPassword)
		require.Equal(t, " Buyer@Example.TEST ", order.GuestEmail)
	}
	n, err = claim()
	require.NoError(t, err)
	require.Zero(t, n)
}

func TestPaidGuestClaimScopeAndEligibility(t *testing.T) {
	db, repo, user := guestClaimDB(t)
	siteA, siteB := uint(21), uint(22)
	const pass = "scope-code"
	for _, status := range []string{"paid", "fulfilling", "partially_delivered", "delivered", "completed", "partially_refunded", "refunded", "pending_payment", "expired", "canceled"} {
		addGuestOrder(t, db, status, nil, &siteA, 0, user.Email, pass, status)
	}
	cancel := time.Now()
	addGuestOrder(t, db, "cancellation", nil, &siteA, 0, user.Email, pass, "paid")
	require.NoError(t, db.Model(&models.Order{}).Where("order_no = ?", "cancellation").Update("canceled_at", cancel).Error)
	addGuestOrder(t, db, "no-payment", nil, &siteA, 0, user.Email, pass, "completed")
	require.NoError(t, db.Model(&models.Order{}).Where("order_no = ?", "no-payment").Update("paid_at", nil).Error)
	addGuestOrder(t, db, "other-user", nil, &siteA, 15, user.Email, pass, "paid")
	addGuestOrder(t, db, "other-email", nil, &siteA, 0, "other@example.test", pass, "paid")
	addGuestOrder(t, db, "main", nil, nil, 0, user.Email, pass, "paid")
	addGuestOrder(t, db, "other-site", nil, &siteB, 0, user.Email, pass, "paid")
	addGuestOrder(t, db, "different-pass", nil, &siteA, 0, user.Email, "another", "paid")
	mixed := addGuestOrder(t, db, "mixed", nil, &siteA, 0, user.Email, pass, "paid")
	addGuestOrder(t, db, "mixed-child", &mixed.ID, &siteB, 0, user.Email, pass, "paid")
	scope := ResellerOrderScope{ResellerID: &siteA}
	for _, pw := range []string{"", "wrong", strings.Repeat("x", 201)} {
		n, err := repo.ClaimPaidGuestOrdersByEmailScoped(user.ID, user.Email, pw, true, scope)
		require.NoError(t, err)
		require.Zero(t, n)
	}
	n, err := repo.ClaimPaidGuestOrdersByEmailScoped(user.ID, user.Email, pass, true, scope)
	require.NoError(t, err)
	require.EqualValues(t, 7, n)
	var claimed []string
	require.NoError(t, db.Model(&models.Order{}).Where("user_id = ?", user.ID).Pluck("order_no", &claimed).Error)
	require.ElementsMatch(t, []string{"paid", "fulfilling", "partially_delivered", "delivered", "completed", "partially_refunded", "refunded"}, claimed)
}

func TestGuestReadCredentialsAfterLinking(t *testing.T) {
	db, repo, user := guestClaimDB(t)
	pass := "original-code"
	root := addGuestOrder(t, db, "linked", nil, nil, user.ID, " Buyer@EXAMPLE.test ", pass, "paid")
	child := addGuestOrder(t, db, "linked-child", &root.ID, nil, user.ID, root.GuestEmail, pass, "paid")
	member := addGuestOrder(t, db, "member", nil, nil, user.ID, "", "", "paid")
	main := ResellerOrderScope{}
	for i, get := range []func(string, string) (*models.Order, error){
		func(e, p string) (*models.Order, error) { return repo.GetByIDAndGuest(root.ID, e, p) },
		func(e, p string) (*models.Order, error) { return repo.GetByOrderNoAndGuest(root.OrderNo, e, p) },
		func(e, p string) (*models.Order, error) { return repo.GetAnyByOrderNoAndGuest(child.OrderNo, e, p) },
		func(e, p string) (*models.Order, error) { return repo.GetByIDAndGuestScoped(root.ID, e, p, main) },
		func(e, p string) (*models.Order, error) {
			return repo.GetByOrderNoAndGuestScoped(root.OrderNo, e, p, main)
		},
		func(e, p string) (*models.Order, error) {
			return repo.GetAnyByOrderNoAndGuestScoped(child.OrderNo, e, p, main)
		},
	} {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			o, err := get(user.Email, " "+pass+" ")
			require.NoError(t, err)
			require.NotNil(t, o)
			for _, creds := range [][2]string{{"", pass}, {user.Email, " "}, {user.Email, "wrong"}} {
				o, err = get(creds[0], creds[1])
				require.NoError(t, err)
				require.Nil(t, o)
			}
		})
	}
	for _, list := range []func(string, string) ([]models.Order, int64, error){
		func(e, p string) ([]models.Order, int64, error) { return repo.ListByGuest(e, p, 1, 20) },
		func(e, p string) ([]models.Order, int64, error) { return repo.ListByGuestScoped(e, p, 1, 20, main) },
	} {
		rows, n, err := list(user.Email, pass)
		require.NoError(t, err)
		require.EqualValues(t, 1, n)
		require.Len(t, rows, 1)
		require.Equal(t, root.ID, rows[0].ID)
		rows, n, err = list("", "")
		require.NoError(t, err)
		require.Zero(t, n)
		require.Empty(t, rows)
	}
	o, err := repo.GetByOrderNoAndGuest(member.OrderNo, "", "")
	require.NoError(t, err)
	require.Nil(t, o)
}

func TestPaidGuestProbeUsesGuestIndex(t *testing.T) {
	db, repo, user := guestClaimDB(t)
	var statement string
	var args []any
	require.NoError(t, db.Callback().Query().After("gorm:query").Register("test:capture_guest_probe", func(tx *gorm.DB) {
		if statement == "" && strings.Contains(tx.Statement.SQL.String(), "orders.user_id = 0") {
			statement = tx.Statement.SQL.String()
			args = append(args, tx.Statement.Vars...)
		}
	}))
	linked, err := repo.ClaimPaidGuestOrdersByEmailScoped(user.ID, user.Email, "", false, ResellerOrderScope{})
	require.NoError(t, err)
	require.Zero(t, linked)
	require.NotEmpty(t, statement)
	var plan []struct{ Detail string }
	require.NoError(t, db.Raw("EXPLAIN QUERY PLAN "+statement, args...).Scan(&plan).Error)
	require.Contains(t, fmt.Sprint(plan), "idx_orders_user_id")
}
