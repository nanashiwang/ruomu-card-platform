package repository

import (
	"errors"
	"strings"
	"time"

	"github.com/dujiao-next/internal/constants"
	"github.com/dujiao-next/internal/models"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// guestOrderQuery 原下单邮箱和查询密码在关联后仍可用于游客入口。
func (r *GormOrderRepository) guestOrderQuery(email, password string, scope *ResellerOrderScope) *gorm.DB {
	email, password = strings.ToLower(strings.TrimSpace(email)), strings.TrimSpace(password)
	if email == "" || password == "" {
		return nil
	}
	q := r.db.Model(&models.Order{}).Where("guest_email <> '' AND guest_password <> '' AND LOWER(TRIM(guest_email)) = ? AND guest_password = ?", email, password)
	if scope != nil {
		q = applyResellerOrderScope(q, *scope)
	}
	return q
}

func (r *GormOrderRepository) getGuestOrder(email, password string, scope *ResellerOrderScope, predicate string, key any) (*models.Order, error) {
	q := r.guestOrderQuery(email, password, scope)
	if q == nil {
		return nil, nil
	}
	var order models.Order
	err := r.withChildren(q.Preload("Items").Preload("Fulfillment")).Where(predicate, key).First(&order).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &order, nil
}

func (r *GormOrderRepository) listGuestOrders(email, password string, page, pageSize int, scope *ResellerOrderScope) ([]models.Order, int64, error) {
	q := r.guestOrderQuery(email, password, scope)
	if q == nil {
		return []models.Order{}, 0, nil
	}
	q = q.Where("parent_id IS NULL")
	var total int64
	if err := q.Count(&total).Error; err != nil {
		return nil, 0, err
	}
	var orders []models.Order
	err := r.withChildren(q.Preload("Items").Preload("Fulfillment")).Order("id DESC").Limit(pageSize).Offset((page - 1) * pageSize).Find(&orders).Error
	return orders, total, err
}

// ClaimPaidGuestOrdersByEmailScoped 仅认领本租户已支付的游客主订单及其子单。
func (r *GormOrderRepository) ClaimPaidGuestOrdersByEmailScoped(userID uint, normalizedEmail, orderPassword string, requirePassword bool, scope ResellerOrderScope) (int64, error) {
	email, password := strings.ToLower(strings.TrimSpace(normalizedEmail)), strings.TrimSpace(orderPassword)
	if userID == 0 || email == "" || (requirePassword && (password == "" || len(password) > 200)) {
		return 0, nil
	}
	candidates := func(db *gorm.DB) *gorm.DB {
		q := applyResellerOrderScope(db.Model(&models.Order{}), scope).
			Where("orders.user_id = 0 AND orders.parent_id IS NULL AND orders.paid_at IS NOT NULL AND orders.canceled_at IS NULL").
			Where("orders.status IN ?", []string{constants.OrderStatusPaid, constants.OrderStatusFulfilling, constants.OrderStatusPartiallyDelivered, constants.OrderStatusDelivered, constants.OrderStatusCompleted, constants.OrderStatusPartiallyRefunded, constants.OrderStatusRefunded}).
			Where("orders.guest_email <> '' AND LOWER(TRIM(orders.guest_email)) = ?", email)
		if requirePassword {
			q = q.Where("orders.guest_password <> '' AND orders.guest_password = ?", password)
		}
		// 异常混属订单整组跳过，避免按父单预加载时暴露其他租户或账号的交付。
		conflicts := db.Model(&models.Order{}).Table("orders AS child").Select("1").
			Where("child.parent_id = orders.id AND (child.user_id <> 0 OR child.reseller_id IS DISTINCT FROM orders.reseller_id OR (child.guest_email <> '' AND LOWER(TRIM(child.guest_email)) <> ?))", email)
		return q.Where("NOT EXISTS (?)", conflicts)
	}
	var ids []uint
	if err := candidates(r.db).Limit(1).Pluck("id", &ids).Error; err != nil || len(ids) == 0 {
		return 0, err
	}

	var linked int64
	err := r.db.Transaction(func(tx *gorm.DB) error {
		// 在写入语句内复核账号、凭据与根单条件。SQLite 的 FOR UPDATE 是空操作，
		// 以有条件的 UPDATE 作为事务第一条语句，避免读事务升级时和其他认领互锁。
		account := tx.Model(&models.User{}).Select("id").Where("id = ? AND LOWER(TRIM(email)) = ? AND LOWER(TRIM(status)) = ?", userID, email, constants.UserStatusActive)
		if !requirePassword {
			account = account.Where("email_verified_at IS NOT NULL AND EXISTS (?)", verifiedOwnerReceipt(tx, userID, email))
		}
		account = account.Clauses(clause.Locking{Strength: "SHARE"})
		roots := candidates(tx).Select("orders.id").Order("orders.id").Clauses(clause.Locking{Strength: "UPDATE"})
		var parents []models.Order
		updates := map[string]any{"user_id": userID, "updated_at": time.Now().UTC()}
		result := tx.Model(&parents).Where("user_id = 0 AND id IN (?) AND EXISTS (?)", roots, account).
			Clauses(clause.Returning{Columns: []clause.Column{{Name: "id"}}}).Updates(updates)
		if result.Error != nil {
			return result.Error
		}
		// 控制 SQLite 单次绑定变量数，所有批次仍共用一个事务。
		for start := 0; start < len(parents); start += 500 {
			batch := parents[start:min(start+500, len(parents))]
			parentIDs := make([]uint, len(batch))
			for i := range batch {
				parentIDs[i] = batch[i].ID
			}
			if err := applyResellerOrderScope(tx.Model(&models.Order{}), scope).Where("parent_id IN ? AND user_id = 0", parentIDs).Updates(updates).Error; err != nil {
				return err
			}
		}
		linked = int64(len(parents))
		return nil
	})
	if err != nil {
		return 0, err
	}
	return linked, nil
}
