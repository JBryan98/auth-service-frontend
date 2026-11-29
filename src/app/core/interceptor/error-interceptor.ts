import { HttpErrorResponse, HttpInterceptorFn, HttpStatusCode } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, throwError } from 'rxjs';
import { NotificationService } from '../../shared/services/notification';
import { ApiError } from '../error/ErrorResponse';

/**
 * Este interceptor maneja los errores de las peticiones HTTP al backend.
 * Se crea una instancia de ApiError con la información del error y se lanza una excepción.
 */
export const errorInterceptor: HttpInterceptorFn = (req, next) => {
  const notificationService = inject(NotificationService);
  const router = inject(Router);
  return next(req).pipe(
    catchError((error) => {
      if (!(error instanceof HttpErrorResponse)) return throwError(() => error);
      if (error.status === 0) {
        return throwError(
          () =>
            new ApiError({
              status: 0,
              title: 'Error de conexión',
              detail: 'No se pudo conectar con el servidor.',
              code: 'NETWORK_ERROR',
            }),
        );
      }
      if (error.status === HttpStatusCode.Forbidden) {
        notificationService.error(
          'No cuentas con los permisos necesarios para acceder a este recurso.',
        );
        router.navigate(['/403']);
      }
      return throwError(() => new ApiError(error.error));
    }),
  );
};
