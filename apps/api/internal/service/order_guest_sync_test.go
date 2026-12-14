package service

import (
	"testing"
	"time"

	"github.com/dujiao-next/internal/constants"
	"github.com/dujiao-next/internal/models"
	"github.com/dujiao-next/internal/repository"
	"github.com/shopspring/decimal"
	"github.com/stretchr/testify/require"
)

func TestOrderEmailOwnershipRequiresAccountReceipt(t *testing.T) {
	auth, db := setupUserAuthServiceChannelIdentityTest(t)
	require.NoError(t, db.AutoMigrate(&models.Order{}, &models.OrderItem{}, &models.Fulfillment{}))
	orders := NewOrderService(OrderServiceOptions{UserRepo: auth.userRepo, OrderRepo: repository.NewOrderRepository(db), EmailVerifyCodeRepo: auth.codeRepo})
	user, _, _, err := auth.Register(" Current@Example.Test ", "synthetic-password-1", "", true, false)
	require.NoError(t, err)
	require.NotNil(t, user.EmailVerifiedAt)
	newReceipt := func(purpose string, email string, owner *uint, verifiedAt *time.Time) models.EmailVerifyCode {
		r := models.EmailVerifyCode{Purpose: purpose, Email: email, UserID: owner, Code: "123456", SentAt: time.Now(), ExpiresAt: time.Now().Add(time.Hour), VerifiedAt: verifiedAt}
		require.NoError(t, db.Create(&r).Error)
		return r
	}
	check := func(want bool) {
		t.Helper()
		got, err := orders.HasVerifiedEmailOwnership(user)
		require.NoError(t, err)
		require.Equal(t, want, got)
	}
	check(false)
	timestamp := user.EmailVerifiedAt.Add(-time.Minute)
	other := user.ID + 7
	// Legacy timestamps may coincide with an unrelated registration, password change or Telegram login.
	for _, purpose := range []string{constants.VerifyPurposeRegister, constants.VerifyPurposeChangeEmailNew, constants.VerifyPurposeTelegramBind, constants.VerifyPurposeReset} {
		newReceipt(purpose, user.Email, nil, &timestamp)
		newReceipt(purpose, user.Email, &other, &timestamp)
	}
	user.TokenVersion++
	user.TokenInvalidBefore = &timestamp
	require.NoError(t, auth.userRepo.Update(user))
	require.NoError(t, db.Create(&models.UserOAuthIdentity{UserID: user.ID, Provider: constants.UserOAuthProviderTelegram, ProviderUserID: "100007", AuthAt: &timestamp}).Error)
	check(false)
	receipt := newReceipt(constants.VerifyPurposeRegister, " Current@EXAMPLE.test ", &user.ID, &timestamp)
	check(true)
	newReceipt(constants.VerifyPurposeChangeEmailOld, user.Email, nil, &timestamp)
	check(false)
	later := timestamp.Add(time.Second)
	newReceipt(constants.VerifyPurposeReset, user.Email, &other, &later)
	newReceipt(constants.VerifyPurposeReset, user.Email, &user.ID, nil)
	check(false)
	newReceipt(constants.VerifyPurposeReset, user.Email, &user.ID, &later)
	check(true)
	require.Error(t, auth.codeRepo.BindUser(receipt.ID, other))
	rows, err := auth.codeRepo.ListVerifiedByEmail(user.Email)
	require.NoError(t, err)
	require.NotEmpty(t, rows)
	require.Empty(t, rows[0].Code)
	// A manual email edit and verification flag confer no ownership over that mailbox's orders.
	newReceipt(constants.VerifyPurposeRegister, "admin-changed@example.test", &other, &timestamp)
	user.Email = "admin-changed@example.test"
	require.NoError(t, auth.userRepo.UpdateAndRevokeEmailProofs(user))
	check(false)
	user.Email = "current@example.test"
	require.NoError(t, auth.userRepo.UpdateAndRevokeEmailProofs(user))
	check(false)
	for _, email := range []string{"", "not-an-email", "Telegram_100@login.local", "Name <current@example.test>"} {
		user.Email = email
		require.NoError(t, auth.userRepo.Update(user))
		res, err := orders.SyncGuestOrdersForUser(MainTenantContext(""), user.ID, "known-pass")
		require.NoError(t, err)
		require.Equal(t, &GuestOrderSyncResult{PlaceholderEmail: true}, res)
	}
	user.Status = constants.UserStatusDisabled
	require.NoError(t, auth.userRepo.Update(user))
	_, err = orders.SyncGuestOrdersForUser(MainTenantContext(""), user.ID, "known-pass")
	require.ErrorIs(t, err, ErrUserDisabled)
	_, err = orders.SyncGuestOrdersForUser(MainTenantContext(""), other, "")
	require.ErrorIs(t, err, ErrNotFound)
}

func TestOrderEmailReceiptsBoundByAuthFlows(t *testing.T) {
	auth, db := setupUserAuthServiceChannelIdentityTest(t)
	proof := NewOrderService(OrderServiceOptions{EmailVerifyCodeRepo: auth.codeRepo})
	issue := func(email, purpose string) models.EmailVerifyCode {
		record := models.EmailVerifyCode{Email: email, Purpose: purpose, Code: "451729", ExpiresAt: time.Now().Add(time.Hour), SentAt: time.Now()}
		require.NoError(t, db.Create(&record).Error)
		return record
	}
	bound := func(record models.EmailVerifyCode, owner uint) {
		t.Helper()
		fresh, err := auth.codeRepo.GetLatest(record.Email, record.Purpose)
		require.NoError(t, err)
		require.NotNil(t, fresh)
		require.Equal(t, record.ID, fresh.ID)
		require.NotNil(t, fresh.VerifiedAt)
		require.Equal(t, &owner, fresh.UserID)
	}
	register := issue("before@example.test", constants.VerifyPurposeRegister)
	user, _, _, err := auth.Register(register.Email, "Synthetic!Pass123", register.Code, true, true)
	require.NoError(t, err)
	bound(register, user.ID)
	verified, err := proof.HasVerifiedEmailOwnership(user)
	require.NoError(t, err)
	require.True(t, verified)
	reset := issue(user.Email, constants.VerifyPurposeReset)
	require.NoError(t, auth.ResetPassword(user.Email, reset.Code, "Synthetic!Pass124"))
	bound(reset, user.ID)
	oldReceipt := issue(user.Email, constants.VerifyPurposeChangeEmailOld)
	newReceipt := issue("after@example.test", constants.VerifyPurposeChangeEmailNew)
	user, err = auth.ChangeEmail(user.ID, newReceipt.Email, oldReceipt.Code, newReceipt.Code)
	require.NoError(t, err)
	bound(oldReceipt, user.ID)
	bound(newReceipt, user.ID)
	verified, err = proof.HasVerifiedEmailOwnership(user)
	require.NoError(t, err)
	require.True(t, verified)
	telegram := issue(user.Email, constants.VerifyPurposeTelegramBind)
	_, _, _, err = auth.BindTelegramChannelByEmailCode(BindTelegramChannelByEmailCodeInput{Email: user.Email, Code: telegram.Code, Identity: TelegramChannelIdentityInput{ChannelUserID: "777777"}})
	require.NoError(t, err)
	bound(telegram, user.ID)
	user.Email = oldReceipt.Email
	verified, err = proof.HasVerifiedEmailOwnership(user)
	require.NoError(t, err)
	require.False(t, verified)
}

func TestGuestClaimAfterPaymentKeepsFinancialSnapshots(t *testing.T) {
	previousDB := models.DB
	payments, db := setupPaymentServiceWalletTest(t)
	pool, err := db.DB()
	require.NoError(t, err)
	t.Cleanup(func() { models.DB = previousDB; _ = pool.Close() })
	require.NoError(t, db.AutoMigrate(&models.EmailVerifyCode{}))
	var schemaBefore, schemaAfter []string
	schema := "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name"
	require.NoError(t, db.Raw(schema).Scan(&schemaBefore).Error)
	money := func(amount int64) models.Money { return models.NewMoneyFromDecimal(decimal.NewFromInt(amount)) }
	now := time.Now().UTC()
	user := &models.User{Email: " Buyer@Example.test ", Status: constants.UserStatusActive, EmailVerifiedAt: &now, TotalSpent: money(40)}
	require.NoError(t, db.Create(user).Error)
	wallet := models.WalletAccount{UserID: user.ID, Balance: money(50)}
	require.NoError(t, db.Create(&wallet).Error)
	require.NoError(t, db.Create(&models.EmailVerifyCode{UserID: &user.ID, Email: "buyer@example.test", Purpose: constants.VerifyPurposeReset, VerifiedAt: &now}).Error)
	users := repository.NewUserRepository(db)
	orders := NewOrderService(OrderServiceOptions{UserRepo: users, EmailVerifyCodeRepo: repository.NewEmailVerifyCodeRepository(db), OrderRepo: payments.orderRepo})
	payments.SetMemberLevelService(NewMemberLevelService(nil, nil, users))
	order := &models.Order{OrderNo: "GUEST-CALLBACK", GuestEmail: "buyer@example.test", GuestPassword: "local-code", Status: constants.OrderStatusPendingPayment, Currency: "CNY", TotalAmount: money(10), DiscountAmount: money(2)}
	require.NoError(t, db.Create(order).Error)
	payment := &models.Payment{OrderID: order.ID, Status: constants.PaymentStatusPending, Amount: money(10), Currency: "CNY"}
	require.NoError(t, db.Create(payment).Error)
	claim := func(want int64) {
		t.Helper()
		result, err := orders.SyncGuestOrdersForUser(MainTenantContext(""), user.ID, "")
		require.NoError(t, err)
		require.True(t, result.EmailVerified)
		require.Equal(t, want, result.LinkedCount)
	}
	claim(0)
	callback := PaymentCallbackInput{PaymentID: payment.ID, OrderNo: order.OrderNo, Status: constants.PaymentStatusSuccess, Amount: money(10), Currency: "CNY"}
	_, err = payments.HandleCallback(callback)
	require.NoError(t, err)
	fresh, err := payments.orderRepo.GetByID(order.ID)
	require.NoError(t, err)
	require.Zero(t, fresh.UserID)
	require.NotNil(t, fresh.PaidAt)
	claim(1)
	claim(0)
	_, err = payments.HandleCallback(callback)
	require.NoError(t, err)
	fresh, err = payments.orderRepo.GetByID(order.ID)
	require.NoError(t, err)
	require.Equal(t, user.ID, fresh.UserID)
	require.Equal(t, "10.00", fresh.TotalAmount.String())
	require.Equal(t, "10.00", fresh.OnlinePaidAmount.String())
	require.Equal(t, "2.00", fresh.DiscountAmount.String())
	_, _, _, err = payments.walletSvc.AdminRefundToWallet(AdminRefundToWalletInput{OrderID: order.ID, Amount: money(1)})
	require.ErrorIs(t, err, ErrWalletNotSupportedForGuest)
	reloaded, err := users.GetByID(user.ID)
	require.NoError(t, err)
	require.Equal(t, user.Email, reloaded.Email)
	require.Equal(t, "40.00", reloaded.TotalSpent.String())
	require.NoError(t, db.First(&wallet, wallet.ID).Error)
	require.Equal(t, "50.00", wallet.Balance.String())
	var txns int64
	require.NoError(t, db.Model(&models.WalletTransaction{}).Count(&txns).Error)
	require.Zero(t, txns)
	require.NoError(t, db.Raw(schema).Scan(&schemaAfter).Error)
	require.Equal(t, schemaBefore, schemaAfter)
}
